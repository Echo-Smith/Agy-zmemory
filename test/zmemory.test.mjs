import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'

const tempRoot = mkdtempSync(join(tmpdir(), 'agy-zmemory-test-'))
process.env.AGY_ZMEMORY_DATA_DIR = join(tempRoot, 'plugin_data')

const { loadSettings, sanitizeSettingsForUi, saveSettings } = await import('../lib/settings.mjs')
const {
  consolidateProject,
  deleteMemory,
  getMemory,
  getProjectStats,
  listMemories,
  readIndex,
  saveMemory,
  searchMemories,
} = await import('../lib/store.mjs')
const { extractFromMessages } = await import('../lib/extractor.mjs')
const { runLlmExtraction } = await import('../lib/llm-extractor.mjs')
const { processHookEvent } = await import('../scripts/hook-runner.mjs')
const { handleJsonRpcMessage, TOOLS } = await import('../scripts/mcp-server.mjs')
const { handleSidecarRequest } = await import('../sidecars/zmemory/main.mjs')

const repoA = join(tempRoot, 'repo-alpha')
const repoB = join(tempRoot, 'repo-beta')

beforeEach(() => {
  rmSync(process.env.AGY_ZMEMORY_DATA_DIR, { recursive: true, force: true })
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('ZCode fine-grained Markdown store', () => {
  it('stores 4-type atomic facts, updates in place, and isolates projects', () => {
    const r1 = saveMemory(repoA, {
      name: 'pnpm-only',
      description: 'Use pnpm for all package management',
      type: 'project',
      content: 'Always use pnpm instead of npm or yarn.',
      why: 'Lockfile is pnpm-lock.yaml',
      howToApply: 'Run pnpm install and pnpm test',
    })
    assert.equal(r1.action, 'created')
    assert.equal(r1.slug, 'pnpm-only')

    // In-place update should not duplicate
    const r2 = saveMemory(repoA, {
      name: 'pnpm-only',
      description: 'Use pnpm v9 for all package management',
      type: 'project',
      content: 'Always use pnpm v9 instead of npm or yarn.',
    })
    assert.equal(r2.action, 'updated')
    assert.equal(listMemories(repoA).length, 1)

    // Save other types
    saveMemory(repoA, {
      name: 'no-driveby-lint',
      description: 'Do not fix unrelated lint errors',
      type: 'feedback',
      content: 'Never touch lint errors outside modified files.',
    })
    saveMemory(repoA, {
      name: 'chinese-replies',
      description: 'User prefers concise Chinese responses',
      type: 'user',
      content: 'Respond concisely in Chinese.',
    })
    saveMemory(repoA, {
      name: 'release-wiki',
      description: 'Release checklist dashboard',
      type: 'reference',
      content: 'See https://internal.example.com/release-checklist',
    })

    const idxA = readIndex(repoA)
    assert.equal(idxA.exists, true)
    assert.equal(idxA.itemCount, 4)
    assert.match(idxA.text, /- \[pnpm-only\]\(pnpm-only\.md\) — \[project\]/)
    assert.match(idxA.text, /- \[no-driveby-lint\]\(no-driveby-lint\.md\) — \[feedback\]/)

    // Strict project isolation
    assert.equal(listMemories(repoB).length, 0)
    assert.equal(readIndex(repoB).exists, false)
  })

  it('blocks secrets and enforces tombstone permanent forgetting', () => {
    assert.throws(
      () =>
        saveMemory(repoA, {
          name: 'api-key',
          type: 'reference',
          content: 'My key is sk-1234567890abcdefghijklmnop',
        }),
      /secret\/credential/i,
    )

    saveMemory(repoA, {
      name: 'old-rule',
      description: 'Use yarn berry',
      type: 'project',
      content: 'Use yarn berry for this project',
    })
    const del = deleteMemory(repoA, 'old-rule', { forget: true })
    assert.equal(del.deleted, true)
    assert.equal(del.forgotten, true)

    // Auto-extraction respecting tombstones must skip re-adding it
    const skipped = saveMemory(
      repoA,
      {
        name: 'old-rule-2',
        description: 'Use yarn berry',
        type: 'project',
        content: 'Use yarn berry for this project',
      },
      { respectTombstones: true },
    )
    assert.equal(skipped.skipped, true)
    assert.equal(skipped.reason, 'tombstoned')
  })

  it('enforces startup line/byte budget cap and consolidates duplicates', () => {
    saveSettings({ maxIndexLines: 20, maxIndexBytes: 25600 })
    for (let i = 1; i <= 25; i += 1) {
      saveMemory(repoA, {
        name: `fact-${i}`,
        description: `Constraint number ${i}`,
        type: 'project',
        content: `Unique constraint content ${i}`,
      })
    }
    const idx = readIndex(repoA)
    assert.equal(idx.truncated, true)
    assert.match(idx.warning, /exceeds startup budget/)

    // Add duplicate content under a different slug and consolidate
    saveMemory(repoA, {
      name: 'fact-1-dup',
      description: 'Duplicate of 1',
      type: 'project',
      content: 'Unique constraint content 1',
    })
    const consolidated = consolidateProject(repoA)
    assert.equal(consolidated.removedDuplicates.length, 1)
    assert.equal(consolidated.totalMemories, 25)
  })
})

describe('Background extractor', () => {
  it('extracts remember and feedback intents from USER_INPUT, and never blind-deletes on forget', () => {
    const res1 = extractFromMessages(repoA, [
      {
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n记住：这个项目必须兼容 Node 20 并且使用 pnpm\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime: 2026\n</ADDITIONAL_METADATA>',
      },
      { role: 'user', content: '以后不要顺手修改无关文件的 lint 报错' },
    ])
    assert.equal(res1.saved.length, 2)
    assert.equal(searchMemories(repoA, { query: 'pnpm' }).length, 1)
    assert.equal(searchMemories(repoA, { type: 'feedback' }).length, 1)

    // Forget intent must NOT silently delete; it only records candidates for interactive confirmation
    const res2 = extractFromMessages(repoA, [{ type: 'USER_INPUT', content: '忘掉 pnpm' }])
    assert.equal(res2.forgotten.length, 0)
    assert.equal(res2.pendingForgets.length, 1)
    assert.equal(res2.pendingForgets[0].candidates.length, 1)
    assert.equal(searchMemories(repoA, { query: 'pnpm' }).length, 1)
  })
})

describe('Antigravity lifecycle hooks (SessionStart, PreInvocation, Stop)', () => {
  it('injects once on SessionStart, debounces PreInvocation, and re-syncs on compaction or delta', () => {
    const artifactDir = join(tempRoot, 'artifacts-conv-1')
    saveMemory(repoA, {
      name: 'node-20',
      description: 'Keep Node 20 compatibility',
      type: 'project',
      content: 'Target Node 20 LTS.',
    })

    // 1. SessionStart injects MEMORY.md index
    const startOut = processHookEvent('SessionStart', {
      cwd: repoA,
      artifactDirectoryPath: artifactDir,
    })
    assert.equal(startOut.injectSteps.length, 1)
    assert.match(
      startOut.injectSteps[0].systemMessage.systemMessage,
      /\[External ZMemory Index — Background Reference Only \(SessionStart\)\]/,
    )

    // 2. PreInvocation with invocationNum > 0 is debounced
    const midTurn = processHookEvent('PreInvocation', {
      cwd: repoA,
      artifactDirectoryPath: artifactDir,
      invocationNum: 2,
      initialNumSteps: 8,
    })
    assert.deepEqual(midTurn, {})

    // 3. PreInvocation at turn start with unchanged hash and no compaction skips injection
    const noDelta = processHookEvent('PreInvocation', {
      cwd: repoA,
      artifactDirectoryPath: artifactDir,
      invocationNum: 0,
      initialNumSteps: 10,
    })
    assert.deepEqual(noDelta, {})

    // 4. Compaction (initialNumSteps drops from 10 to 3) triggers Compaction Sync re-injection
    const compacted = processHookEvent('PreInvocation', {
      cwd: repoA,
      artifactDirectoryPath: artifactDir,
      invocationNum: 0,
      initialNumSteps: 3,
    })
    assert.equal(compacted.injectSteps.length, 1)
    assert.match(compacted.injectSteps[0].systemMessage.systemMessage, /Compaction Sync/)

    // 5. Updating memory triggers Index Delta re-injection
    saveMemory(repoA, {
      name: 'strict-esm',
      description: 'Use ESM modules only',
      type: 'project',
      content: 'All files use .mjs ESM syntax.',
    })
    const delta = processHookEvent('PreInvocation', {
      cwd: repoA,
      artifactDirectoryPath: artifactDir,
      invocationNum: 0,
      initialNumSteps: 5,
    })
    assert.equal(delta.injectSteps.length, 1)
    assert.match(delta.injectSteps[0].systemMessage.systemMessage, /Index Delta/)
    assert.match(delta.injectSteps[0].systemMessage.systemMessage, /strict-esm/)
  })

  it('incrementally reads real Antigravity USER_INPUT transcript.jsonl on Stop and never blocks loop', () => {
    const artifactDir = join(tempRoot, 'artifacts-conv-2')
    const transcript = join(tempRoot, 'transcript.jsonl')
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-29T12:43:25Z',
        content:
          '<USER_REQUEST>\n记住：这个仓库统一使用 vitest 跑单测\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-29T20:43:25+08:00.\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '好的，后续测试统一用 vitest。',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: '记住：这是工具输出噪音，不应被当成用户输入保存',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<SYSTEM_MESSAGE>\n记住：系统消息也不应被当成用户输入保存\n</SYSTEM_MESSAGE>',
      }),
    ]
    writeFileSync(transcript, `${lines.join('\n')}\n`, 'utf8')

    const out = processHookEvent('Stop', {
      cwd: repoA,
      artifactDirectoryPath: artifactDir,
      transcriptPath: transcript,
      terminationReason: 'NO_TOOL_CALL',
    })
    assert.deepEqual(out, {})
    const hits = searchMemories(repoA, { query: 'vitest' })
    assert.equal(hits.length, 1)
    assert.equal(listMemories(repoA).length, 1)
    assert.equal(hits[0].content.includes('<ADDITIONAL_METADATA>'), false)
  })
})

describe('MCP server & manifest compliance', () => {
  it('exposes 8 zmemory_* tools and handles JSON-RPC calls cleanly', () => {
    const listResp = handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(listResp.result.tools.length, 8)
    for (const tool of TOOLS) {
      assert.match(tool.name, /^zmemory_/)
    }

    const saveResp = handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'zmemory_save',
        arguments: {
          cwd: repoA,
          name: 'mcp-fact',
          type: 'project',
          content: 'Created via MCP tool.',
        },
      },
    })
    assert.equal(saveResp.result.isError, false)
    assert.equal(getMemory(repoA, 'mcp-fact')?.name, 'mcp-fact')

    const stats = getProjectStats(repoA)
    assert.equal(stats.totalMemories, 1)
    assert.equal(stats.byType.project, 1)
  })

  it('complies with Antigravity plugin.json schema and COMPANION_PLUGINS.md UI rules', () => {
    const allowedKeys = new Set([
      'name',
      'description',
      'logo',
      'suggestedPrompts',
      'displayName',
      'version',
      'author',
      'homepage',
      'repository',
      'disabled',
    ])
    const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
    for (const key of Object.keys(manifest)) {
      assert.equal(allowedKeys.has(key), true, `Disallowed plugin.json top-level field: ${key}`)
    }
    assert.equal(manifest.name, 'agy-powertools-mods-zmemory')

    const sidecarSrc = readFileSync(new URL('../sidecars/zmemory/main.mjs', import.meta.url), 'utf8')
    assert.match(sidecarSrc, /data-agy-ext-root="agy-powertools-mods-zmemory"/)
    assert.equal(/\.innerHTML\b/.test(sidecarSrc), false)
    assert.equal(/\beval\s*\(/.test(sidecarSrc), false)
  })
})

describe('ZCode v4 LLM background extractor', () => {
  it('sends existing memory manifest, applies save/update/delete, blocks secrets, and masks apiKey for UI', async () => {
    saveSettings({
      llmExtract: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'mock-model',
        apiKey: 'secret-test-key-123456',
      },
    })
    const uiSafe = sanitizeSettingsForUi(loadSettings())
    assert.equal(uiSafe.llmExtract.hasApiKey, true)
    assert.equal('apiKey' in uiSafe.llmExtract, false)

    // Pre-seed two existing memories: one to update in place, one to delete as outdated
    saveMemory(repoA, {
      name: 'node-version',
      description: 'Keep Node 18 compatibility',
      type: 'project',
      content: 'Target Node 18 LTS.',
    })
    saveMemory(repoA, {
      name: 'use-jest',
      description: 'Run tests with Jest',
      type: 'project',
      content: 'Use Jest for unit tests.',
    })

    let receivedUserPrompt = ''
    let receivedEndpoint = ''
    const mockFetch = async (url, init) => {
      receivedEndpoint = String(url)
      const parsed = JSON.parse(init.body)
      receivedUserPrompt = parsed.messages[1].content
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    actions: [
                      {
                        op: 'save',
                        slug: 'node-version',
                        name: 'node-version',
                        description: 'Upgraded to Node 20 LTS',
                        type: 'project',
                        content: 'Project requires Node 20 LTS.',
                      },
                      {
                        op: 'delete',
                        slug: 'use-jest',
                      },
                      {
                        op: 'save',
                        name: 'leaked-token',
                        description: 'Should be blocked by secret guard',
                        type: 'reference',
                        content: 'Use sk-1234567890abcdefghijklmnop',
                      },
                    ],
                  }),
                },
              },
            ],
          }
        },
      }
    }

    const result = await runLlmExtraction(
      repoA,
      [
        { role: 'user', content: 'We upgraded to Node 20 and migrated off Jest to node:test.' },
        { role: 'assistant', content: 'Understood, I will use node:test on Node 20.' },
      ],
      {
        baseUrl: 'https://mock.local/v1',
        model: 'mock-model',
        apiKey: 'mock-key',
        timeoutMs: 5000,
      },
      { fetchImpl: mockFetch },
    )

    assert.equal(receivedEndpoint, 'https://mock.local/v1/chat/completions')
    assert.match(receivedUserPrompt, /## Existing memory files/)
    assert.match(receivedUserPrompt, /node-version\.md/)
    assert.match(receivedUserPrompt, /use-jest\.md/)
    assert.deepEqual(result.saved, ['node-version'])
    assert.deepEqual(result.deleted, ['use-jest'])
    assert.equal(result.skipped, 1) // secret blocked
    assert.equal(getMemory(repoA, 'node-version')?.description, 'Upgraded to Node 20 LTS')
    assert.equal(getMemory(repoA, 'use-jest'), null)
    assert.equal(getMemory(repoA, 'leaked-token'), null)
  })
})

describe('Sidecar Host validation and fail-closed token auth', () => {
  async function invokeSidecar({ method = 'GET', url = '/', headers = {}, token = '' }) {
    let status = 0
    let resHeaders = {}
    let body = ''
    const req = { method, url, headers }
    const res = {
      writeHead(code, h) {
        status = code
        resHeaders = h || {}
      },
      end(chunk) {
        body = String(chunk || '')
      },
    }
    await handleSidecarRequest(req, res, { token, preloadJs: '// preload' })
    return { status, headers: resHeaders, body }
  }

  it('rejects non-loopback Host headers with 403', async () => {
    const r1 = await invokeSidecar({
      url: '/?token=secret-tok',
      headers: { host: 'evil.example.com:63046' },
      token: 'secret-tok',
    })
    assert.equal(r1.status, 403)

    const r2 = await invokeSidecar({
      url: '/api/settings',
      headers: {},
      token: 'secret-tok',
    })
    assert.equal(r2.status, 403)
  })

  it('fails closed (401) when token is missing, omitted, or wrong, and never leaks token in HTML', async () => {
    // 1. Server configured without token -> fail-closed 401
    const noServerTok = await invokeSidecar({
      url: '/',
      headers: { host: '127.0.0.1:63046' },
      token: '',
    })
    assert.equal(noServerTok.status, 401)

    // 2. Request to / without token -> 401
    const noReqTok = await invokeSidecar({
      url: '/',
      headers: { host: '127.0.0.1:63046' },
      token: 'super-secret-ui-token',
    })
    assert.equal(noReqTok.status, 401)

    // 3. Request to / with valid ?token= -> 200, sets HttpOnly cookie, HTML never contains token
    const okRoot = await invokeSidecar({
      url: '/?token=super-secret-ui-token',
      headers: { host: '127.0.0.1:63046' },
      token: 'super-secret-ui-token',
    })
    assert.equal(okRoot.status, 200)
    assert.equal(okRoot.body.includes('super-secret-ui-token'), false)
    assert.match(String(okRoot.headers['Set-Cookie'] || ''), /zmemory_token=super-secret-ui-token; HttpOnly; SameSite=Strict/)

    // 4. Subsequent /api/settings using HttpOnly cookie -> 200
    const okApiCookie = await invokeSidecar({
      url: '/api/settings',
      headers: { host: 'localhost:63046', cookie: 'zmemory_token=super-secret-ui-token' },
      token: 'super-secret-ui-token',
    })
    assert.equal(okApiCookie.status, 200)

    // 5. Wrong token -> 401
    const badTok = await invokeSidecar({
      url: '/api/settings',
      headers: { host: '127.0.0.1:63046', 'x-sidecar-token': 'wrong-token' },
      token: 'super-secret-ui-token',
    })
    assert.equal(badTok.status, 401)
  })
})
