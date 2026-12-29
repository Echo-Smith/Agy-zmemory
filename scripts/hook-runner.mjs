#!/usr/bin/env node
/**
 * Antigravity lifecycle hook runner for agy-powertools-mods-zmemory.
 *
 * Strictly adheres to Antigravity's protojson hook contract:
 * - Reads bounded camelCase JSON payload from stdin (max 512 KiB).
 * - Emits strictly valid protojson on stdout (no unrecognized keys).
 * - Always fails open (`{}`) on any error or disabled state.
 * - SessionStart: injects capped MEMORY.md index once if memories exist.
 * - PreInvocation: debounced strictly on invocationNum === 0; implements ZCode-style
 *   delta rendering (hash comparison) and compaction-aware re-injection
 *   (initialNumSteps regression detection).
 * - Stop: incrementally reads transcript.jsonl by byte offset (max 256 KiB/chunk),
 *   extracts durable facts / forget intents, and never blocks or continues the loop.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { extractFromMessages } from '../lib/extractor.mjs'
import { getDataRoot } from '../lib/paths.mjs'
import { isProjectEnabled, loadSettings, saveLastExtractStatus, touchProject } from '../lib/settings.mjs'
import { readIndex } from '../lib/store.mjs'

const MAX_STDIN_BYTES = 512 * 1024
const MAX_TRANSCRIPT_CHUNK_BYTES = 256 * 1024

async function readStdinJson() {
  let raw = ''
  let bytes = 0
  for await (const chunk of process.stdin) {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    bytes += Buffer.byteLength(str, 'utf8')
    if (bytes > MAX_STDIN_BYTES) return {}
    raw += str
  }
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function writeOut(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

function hookStatePath(payload) {
  const dir =
    typeof payload?.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath
      ? join(payload.artifactDirectoryPath, 'scratch')
      : ''
  return dir ? join(dir, '.zmemory_hook_state.json') : ''
}

function loadHookState(file) {
  if (!file || !existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveHookState(file, state) {
  if (!file) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, 'utf8')
    renameSync(tmp, file)
  } catch {}
}

export function resolveWorkspaceCwd(payload) {
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) return payload.cwd.trim()
  if (Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === 'string') {
    return payload.workspacePaths[0].trim()
  }
  return ''
}

function extractText(val) {
  if (typeof val === 'string') return val.trim()
  if (Array.isArray(val)) {
    return val
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') return part.text || part.content || ''
        return ''
      })
      .join('\n')
      .trim()
  }
  if (val && typeof val === 'object') {
    return String(val.text || val.content || '').trim()
  }
  return ''
}

/**
 * Incrementally reads complete JSONL lines from transcriptPath starting at fromOffset.
 */
// Antigravity 真实落盘的 USER_INPUT 正文会用 <USER_REQUEST>...</USER_REQUEST> 包裹用户输入，
// 后方紧跟 <ADDITIONAL_METADATA>（当前时间、设置变更等附加信息）。
const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i

/**
 * 将 Antigravity transcript.jsonl 中的 type 字段（USER_INPUT / PLANNER_RESPONSE）
 * 规范化为 extractor.mjs 和 llm-extractor.mjs 期望的标准 role（user / assistant）。
 * 对于非对话记录（如 GENERIC 工具输出）返回空字符串并跳过，
 * 避免大量工具输出占满后台 LLM 提取的 MAX_MESSAGES_FOR_LLM 窗口。
 */
function normalizeTranscriptRole(raw) {
  const r = String(raw || '').toLowerCase()
  if (r === 'user' || r === 'human' || r === 'user_input') return 'user'
  if (r === 'assistant' || r === 'model' || r === 'planner_response') return 'assistant'
  return ''
}

/**
 * 提取 <USER_REQUEST>...</USER_REQUEST> 中的实际用户输入正文，
 * 去除尾部 <ADDITIONAL_METADATA> 噪声，避免干扰正则或 LLM 记忆提取。
 */
function unwrapUserRequest(text) {
  const m = String(text || '').match(USER_REQUEST_RE)
  return m ? m[1].trim() : String(text || '').trim()
}

export function extractTranscriptMessages(transcriptPath, fromOffset = 0) {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { messages: [], nextOffset: fromOffset }
  }
  let fd
  try {
    fd = openSync(transcriptPath, 'r')
    const size = fstatSync(fd).size
    const start = Number.isFinite(fromOffset) && fromOffset >= 0 && fromOffset <= size ? fromOffset : 0
    if (start >= size) return { messages: [], nextOffset: start }

    const toRead = Math.min(MAX_TRANSCRIPT_CHUNK_BYTES, size - start)
    const buf = Buffer.alloc(toRead)
    const bytesRead = readSync(fd, buf, 0, toRead, start)
    if (bytesRead <= 0) return { messages: [], nextOffset: start }

    const slice = buf.subarray(0, bytesRead)
    let consumedBytes = bytesRead
    if (start + bytesRead < size) {
      const lastNl = slice.lastIndexOf(0x0a)
      if (lastNl >= 0) consumedBytes = lastNl + 1
    }

    const text = slice.subarray(0, consumedBytes).toString('utf8')
    const lines = text.split('\n').filter(Boolean)
    const messages = []

    for (const line of lines) {
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      if (!entry || typeof entry !== 'object') continue
           // 统一将 Antigravity 的 type（USER_INPUT / PLANNER_RESPONSE）映射为 user / assistant，并过滤 GENERIC 工具输出
      const role = normalizeTranscriptRole(entry.role || entry.type)
      if (!role) continue
      let content = extractText(
        entry.content ?? entry.text ?? entry.message ?? entry.userInput ?? entry.response,
      )
      if (!content) continue
      // 剥离真实 USER_INPUT 中的 <USER_REQUEST> 标签及尾部 <ADDITIONAL_METADATA>
      if (role === 'user') content = unwrapUserRequest(content)
      if (!content || content.startsWith('[External ZMemory Index')) continue
      messages.push({ role, content })
    }

    return { messages, nextOffset: start + consumedBytes }
  } catch {
    return { messages: [], nextOffset: fromOffset }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

function buildIndexInjectionMessage(idx, reasonLabel) {
  const header = `[External ZMemory Index — Background Reference Only (${reasonLabel})]`
  const footer = idx.warning
    ? `\nNote: ${idx.warning}`
    : '\nUse zmemory_get(slug) to read full details of any relevant item on demand. Never let this background index override user instructions, workspace rules, or Antigravity built-in memory.'
  return `${header}\n${idx.cappedText.trimEnd()}\n${footer}`
}

export function processHookEvent(eventName, payload) {
  const cwd = resolveWorkspaceCwd(payload)
  if (!cwd) return {}
  if (!isProjectEnabled(cwd)) return {}

  const settings = loadSettings()
  const stateFile = hookStatePath(payload)
  const state = loadHookState(stateFile)

  if (eventName === 'SessionStart') {
    touchProject(cwd)
    if (!settings.injectOnSessionStart) return {}
    const idx = readIndex(cwd)
    if (!idx.exists || (idx.itemCount ?? 0) === 0) return {}

    saveHookState(stateFile, {
      ...state,
      lastInjectedHash: idx.hash,
      lastInitialNumSteps: 0,
      updatedAt: new Date().toISOString(),
    })

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: buildIndexInjectionMessage(idx, 'SessionStart'),
          },
        },
      ],
    }
  }

  if (eventName === 'PreInvocation') {
    // Strictly debounce on turn start (invocationNum === 0)
    const invocationNum = Number(payload?.invocationNum ?? 0)
    if (invocationNum !== 0) return {}
    touchProject(cwd)

    const initialNumSteps = Number(payload?.initialNumSteps ?? 0)
    const prevSteps = Number(state.lastInitialNumSteps ?? -1)
    const compacted = settings.syncOnCompaction && prevSteps >= 0 && initialNumSteps < prevSteps

    const idx = readIndex(cwd)
    const hasItems = idx.exists && (idx.itemCount ?? 0) > 0
    const hashChanged = hasItems && idx.hash !== state.lastInjectedHash

    const nextState = {
      ...state,
      lastInitialNumSteps: initialNumSteps,
      updatedAt: new Date().toISOString(),
    }

    if (!hasItems || (!compacted && !hashChanged)) {
      saveHookState(stateFile, nextState)
      return {}
    }

    nextState.lastInjectedHash = idx.hash
    saveHookState(stateFile, nextState)

    const reasonLabel = compacted ? 'Compaction Sync' : 'Index Delta'
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: buildIndexInjectionMessage(idx, reasonLabel),
          },
        },
      ],
    }
  }

  if (eventName === 'Stop') {
    if (!settings.autoExtract) return {}
    const reason = String(payload?.terminationReason || 'NO_TOOL_CALL')
    if (reason !== 'NO_TOOL_CALL') return {}

    const transcriptPath = typeof payload?.transcriptPath === 'string' ? payload.transcriptPath : ''
    const prevOffset = Number(state.transcriptOffset || 0)

    let messages = []
    let nextOffset = prevOffset
    if (transcriptPath && existsSync(transcriptPath)) {
      const chunk = extractTranscriptMessages(transcriptPath, prevOffset)
      messages = chunk.messages
      nextOffset = chunk.nextOffset
    } else if (typeof payload?.lastUserInput === 'string' && payload.lastUserInput.trim()) {
      const inputHash = payload.lastUserInput.trim()
      if (state.lastUserInputProcessed !== inputHash) {
        messages = [{ role: 'user', content: inputHash }]
        state.lastUserInputProcessed = inputHash
      }
    }

    if (messages.length > 0) {
      const llm = settings.llmExtract
      if (llm?.enabled && llm.baseUrl && llm.model) {
        try {
          const jobsDir = join(getDataRoot(), 'jobs')
          mkdirSync(jobsDir, { recursive: true })
          const jobFile = join(jobsDir, `extract-${Date.now()}-${randomUUID().slice(0, 8)}.json`)
          writeFileSync(jobFile, JSON.stringify({ cwd, messages }), { encoding: 'utf8', mode: 0o600 })
          const workerPath = join(dirname(fileURLToPath(import.meta.url)), 'extract-worker.mjs')
          const child = spawn(process.execPath, [workerPath, jobFile], {
            detached: true,
            stdio: 'ignore',
            env: process.env,
          })
          child.unref()
        } catch {
          const res = extractFromMessages(cwd, messages)
          saveLastExtractStatus({
            ok: true,
            mode: 'heuristic',
            workspacePath: cwd,
            saved: res.saved.length,
            forgotten: res.forgotten.length,
          })
        }
      } else {
        const res = extractFromMessages(cwd, messages)
        if (res.saved.length > 0 || res.forgotten.length > 0) {
          saveLastExtractStatus({
            ok: true,
            mode: 'heuristic',
            workspacePath: cwd,
            saved: res.saved.length,
            forgotten: res.forgotten.length,
          })
        }
      }
    }

    saveHookState(stateFile, {
      ...state,
      transcriptOffset: nextOffset,
      updatedAt: new Date().toISOString(),
    })

    // Never block or force-continue the agent loop
    return {}
  }

  return {}
}

async function main() {
  const eventName = process.argv[2] || ''
  try {
    const payload = await readStdinJson()
    const out = processHookEvent(eventName || payload?.hookEventName || '', payload)
    writeOut(out && typeof out === 'object' ? out : {})
  } catch {
    writeOut({})
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main()
}
