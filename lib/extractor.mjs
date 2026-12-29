/**
 * ZCode-style background memory extractor (zero-dependency local heuristic engine).
 *
 * Inspects recent user turns and extracts durable, reusable facts across ZCode's
 * 4 memory types (`user`, `feedback`, `project`, `reference`) while handling
 * explicit remember/forget intents and filtering secrets & transient noise.
 */
import { createHash } from 'node:crypto'
import { containsSecret, saveMemory, searchMemories } from './store.mjs'

const FORGET_PATTERNS = [
  /^(?:请)?(?:忘掉|忘记|删掉记忆|删除记忆|别再记(?:着|住)?)(?:关于)?[：:，,\s]*(.+)$/i,
  /^(?:please\s+)?forget(?:\s+about|\s+that)?[:,\s]+(.+)$/i,
]

const REMEMBER_PATTERNS = [
  /^(?:请)?(?:记住|记一下|帮我记(?:着|住)?)(?:一下)?[：:，,\s]*(.+)$/i,
  /^(?:please\s+)?(?:always\s+)?remember(?:\s+that)?[:,\s]+(.+)$/i,
]

const FEEDBACK_PATTERNS = [
  /(?:以后|下次|从现在起)(?:不要|别|请勿|统一|一律|务必|必须)([^。！？\n]{4,140})/,
  /(?:不要顺手|别顺手|不要修改无关|不要自动)([^。！？\n]{3,120})/,
  /\b(?:never|do not|don't|please don't|always)\s+(?:use|modify|edit|commit|run|touch|auto-?format|change)\b([^.!?\n]{3,140})/i,
]

const USER_HINTS = [
  /习惯|偏好|喜欢用|我平时|我个人|我的风格|回复用|用中文|用英文/,
  /\b(?:i prefer|my preference|my style|i usually|i am a|i'm a)\b/i,
]

const PROJECT_HINTS = [
  /这个项目|本项目|当前项目|仓库|兼容|依赖|构建|测试命令|部署|规范|架构|分支|包管理器|pnpm|yarn|npm|node\s*\d+/i,
  /\b(?:this project|this repo|repository|compatible with|must support|build command|test command|convention)\b/i,
]

const FEEDBACK_HINTS = [
  /不要|别再|请勿|禁止|务必|以后|下次|纠正|别顺手/,
  /\b(?:don't|do not|never|avoid|stop doing|always confirm|instead of)\b/i,
]

const REFERENCE_HINTS = [
  /https?:\/\/\S+/,
  /文档地址|参考链接|监控面板|仪表盘|wiki|linear|jira|notion|grafana|sentry/i,
]

function unwrapUserRequest(raw) {
  const s = String(raw || '')
  if (/<SYSTEM_MESSAGE>/i.test(s) && !/<USER_REQUEST>/i.test(s)) return ''
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  if (m) return m[1].trim()
  return s.trim()
}

function stripCodeBlocks(text) {
  return unwrapUserRequest(text).replace(/```[\s\S]*?```/g, ' ').trim()
}

export function classifyMemoryType(text, defaultType = 'project') {
  const s = String(text || '')
  if (REFERENCE_HINTS.some((re) => re.test(s)) && /https?:\/\/\S+/.test(s)) {
    return 'reference'
  }
  if (FEEDBACK_HINTS.some((re) => re.test(s))) {
    return 'feedback'
  }
  if (USER_HINTS.some((re) => re.test(s)) && !PROJECT_HINTS.some((re) => re.test(s))) {
    return 'user'
  }
  if (PROJECT_HINTS.some((re) => re.test(s))) {
    return 'project'
  }
  return defaultType
}

function deriveFactName(text, type) {
  const clean = String(text || '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[`'"*_#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  // Extract a concise title (up to 48 chars)
  const title = clean.split(/[。！？.!?\n;；]/)[0].trim().slice(0, 48)
  if (title.length >= 3) return title
  const hash = createHash('sha256').update(String(text || '')).digest('hex').slice(0, 8)
  return `${type}-${hash}`
}

function cleanCandidateSentence(raw) {
  return String(raw || '')
    .replace(/^[：:，,\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Extracts candidate operations (`save` or `forget`) from a single user message.
 */
export function extractCandidatesFromText(rawText) {
  const text = stripCodeBlocks(rawText)
  if (!text || text.length < 6 || text.length > 4000) return []
  if (text.startsWith('[External ZMemory') || text.startsWith('[External Hy-Memory')) return []
  if (containsSecret(text)) return []

  const ops = []
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

  for (const line of lines) {
    // 1. Explicit forget intent: never blind-delete in background hook;
    //    defer to interactive agent confirmation (zmemory_search -> confirm -> zmemory_forget).
    let matchedForget = false
    for (const re of FORGET_PATTERNS) {
      const m = line.match(re)
      if (m && m[1]) {
        const target = cleanCandidateSentence(m[1])
        if (target.length >= 2) {
          ops.push({ op: 'forget_confirm_required', query: target })
          matchedForget = true
          break
        }
      }
    }
    if (matchedForget) continue

    // 2. Explicit remember intent
    let matchedRemember = false
    for (const re of REMEMBER_PATTERNS) {
      const m = line.match(re)
      if (m && m[1]) {
        const fact = cleanCandidateSentence(m[1])
        if (fact.length >= 4 && !containsSecret(fact)) {
          const type = classifyMemoryType(fact, 'project')
          ops.push({
            op: 'save',
            name: deriveFactName(fact, type),
            description: fact.slice(0, 140),
            type,
            content: fact,
            why: 'Explicitly requested by the user to remember across sessions.',
          })
          matchedRemember = true
          break
        }
      }
    }
    if (matchedRemember) continue

    // 3. Implicit strong feedback / preference rules (only for concise direct sentences)
    if (line.length <= 240) {
      for (const re of FEEDBACK_PATTERNS) {
        if (re.test(line)) {
          const fact = cleanCandidateSentence(line)
          if (fact.length >= 8 && !containsSecret(fact)) {
            const type = classifyMemoryType(fact, 'feedback')
            ops.push({
              op: 'save',
              name: deriveFactName(fact, type),
              description: fact.slice(0, 140),
              type,
              content: fact,
              why: 'Captured from user correction or standing preference in conversation.',
            })
            break
          }
        }
      }
    }
  }

  return ops
}

const USER_ROLES = new Set(['user', 'human', 'user_input'])

/**
 * Applies extracted operations from a batch of conversation messages to a project's store.
 * Note: Forget intents are intentionally NOT auto-deleted here to prevent accidental
 * deletion on loose keyword matches; users confirm candidates interactively via MCP.
 */
export function extractFromMessages(workspacePath, messages) {
  const summary = { saved: [], forgotten: [], pendingForgets: [], skipped: 0 }
  if (!workspacePath || !Array.isArray(messages) || messages.length === 0) return summary

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    const role = String(msg.role || msg.type || '').toLowerCase()
    if (!USER_ROLES.has(role)) continue
    const ops = extractCandidatesFromText(msg.content)

    for (const item of ops) {
      if (item.op === 'forget_confirm_required') {
        const candidates = searchMemories(workspacePath, { query: item.query, limit: 5 }).map(
          (m) => m.slug,
        )
        summary.pendingForgets.push({ query: item.query, candidates })
        continue
      }

      if (item.op === 'save') {
        try {
          const res = saveMemory(
            workspacePath,
            {
              name: item.name,
              description: item.description,
              type: item.type,
              content: item.content,
              why: item.why,
            },
            { respectTombstones: true },
          )
          if (res.skipped) {
            summary.skipped += 1
          } else {
            summary.saved.push(res.slug)
          }
        } catch {
          summary.skipped += 1
        }
      }
    }
  }

  return summary
}
