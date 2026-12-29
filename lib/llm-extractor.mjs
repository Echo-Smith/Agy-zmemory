/**
 * ZCode v4-aligned LLM background memory extractor (zero-dependency native fetch).
 *
 * Mirrors ZCode's `extraction-prompt.md` + `dream-prompt.md` discipline:
 * - Supplies the existing project memory manifest so the model updates in place
 *   rather than creating duplicates.
 * - Extracts durable facts across the 4 ZCode types (user, feedback, project, reference).
 * - Converts relative dates ("yesterday", "last week") to absolute ISO dates.
 * - Prunes/deletes contradicted or forgotten memories.
 * - Outputs nothing (`actions: []`) when the turn has no durable signal.
 * - Enforces local secret guard and tombstone suppression on every action.
 */
import { normalizeMemoryType } from './frontmatter.mjs'
import { saveLastExtractStatus } from './settings.mjs'
import { deleteMemory, listMemories, saveMemory } from './store.mjs'

const MAX_MESSAGES_FOR_LLM = 8
const MAX_CHARS_PER_MESSAGE = 1600

export function buildZCodeExtractionSystemPrompt(todayIso) {
  return [
    'You are the background memory extraction subagent for a coding workspace (ZCode v4 memory protocol).',
    'Analyze ONLY the recent conversation messages provided by the user and decide whether to create, update, or remove persistent project memories.',
    '',
    'Memory types (choose exactly one):',
    '- user: user identity, expertise, habits, and communication/workflow preferences in this workspace.',
    '- feedback: explicit or implicit corrections, behavioral guardrails, or confirmations of how the agent should/should not work.',
    '- project: durable project goals, architectural constraints, environment requirements, or milestones.',
    '- reference: pointers to external docs, issue trackers, dashboards, or resources.',
    '',
    'Strict rules:',
    '1. Check the Existing Memory Files list FIRST. Always update an existing file (reuse its `slug`) rather than creating a near-duplicate.',
    '2. If nothing in the recent messages is worth persisting across future sessions, return `{"actions":[]}`.',
    '3. If the user explicitly asks to remember something, save it immediately in the best-fitting type.',
    '4. If the user asks to forget something, or if a recent turn clearly disproves/supersedes an existing memory, emit a `forget` or `delete` action with that existing `slug`.',
    `5. Convert relative dates ("today", "yesterday", "last week") into absolute dates using today=${todayIso}.`,
    '6. Keep each `description` a concise single line (<= 140 chars) suitable for MEMORY.md.',
    '7. NEVER save secrets, API keys, tokens, passwords, code structure dumps, git history, transient debugging output, or static rules already in AGENTS.md.',
    '',
    'Output STRICT JSON only (no markdown fences, no commentary):',
    '{"actions":[{"op":"save"|"delete"|"forget","slug":"optional-existing-slug","name":"short-title","description":"one-line hook","type":"user"|"feedback"|"project"|"reference","content":"detailed fact","why":"optional rationale","howToApply":"optional guidance"}]}',
  ].join('\n')
}

export function buildZCodeExtractionUserPrompt(existingMemories, messages) {
  const manifestLines =
    existingMemories.length > 0
      ? existingMemories
          .slice(0, 80)
          .map((m) => `- [${m.type}] ${m.slug}.md (${m.updatedAt || 'unknown'}): ${m.description}`)
          .join('\n')
      : '(none)'

  const recent = messages
    .slice(-MAX_MESSAGES_FOR_LLM)
    .map((m) => {
      const role = String(m.role || 'user').toUpperCase()
      const text = String(m.content || '').slice(0, MAX_CHARS_PER_MESSAGE).trim()
      return `[${role}]\n${text}`
    })
    .join('\n\n')

  return `## Existing memory files\n${manifestLines}\n\n## Recent conversation messages\n${recent}`
}

function buildChatCompletionsUrl(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!clean) throw new Error('LLM baseUrl is empty')
  if (/\/chat\/completions$/i.test(clean)) return clean
  return `${clean}/chat/completions`
}

export function parseLlmActionsResponse(rawText) {
  let text = String(rawText || '').trim()
  if (!text || /^nothing to save\.?$/i.test(text)) return []
  // Strip optional markdown code fences
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fence) text = fence[1].trim()
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.actions)) {
    return []
  }
  return parsed.actions.filter((a) => a && typeof a === 'object')
}

export async function callOpenAiCompatibleChat({
  baseUrl,
  apiKey,
  model,
  messages,
  timeoutMs = 25000,
  fetchImpl = globalThis.fetch,
}) {
  const endpoint = buildChatCompletionsUrl(baseUrl)
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages,
      response_format: { type: 'json_object' },
    }),
  })

  if (!res.ok) {
    const errBody = await res.text().catch(() => '')
    throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 200)}`)
  }

  const data = await res.json()
  const content = data?.choices?.[0]?.message?.content
  if (typeof content !== 'string') {
    throw new Error('LLM response missing choices[0].message.content')
  }
  return content
}

export async function runLlmExtraction(workspacePath, messages, llmConfig, opts = {}) {
  const todayIso = new Date().toISOString().slice(0, 10)
  const existing = listMemories(workspacePath)
  const systemPrompt = buildZCodeExtractionSystemPrompt(todayIso)
  const userPrompt = buildZCodeExtractionUserPrompt(existing, messages)

  const rawReply = await callOpenAiCompatibleChat({
    baseUrl: llmConfig.baseUrl,
    apiKey: llmConfig.apiKey,
    model: llmConfig.model,
    timeoutMs: llmConfig.timeoutMs || 25000,
    fetchImpl: opts.fetchImpl || globalThis.fetch,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  })

  const actions = parseLlmActionsResponse(rawReply)
  const summary = { mode: 'llm', saved: [], deleted: [], forgotten: [], skipped: 0 }

  for (const act of actions) {
    const op = String(act.op || '').toLowerCase()
    if (op === 'delete' || op === 'forget') {
      const target = String(act.slug || act.name || '').trim()
      if (!target) continue
      const res = deleteMemory(workspacePath, target, { forget: op === 'forget' })
      if (res.deleted) {
        if (op === 'forget') summary.forgotten.push(res.slug)
        else summary.deleted.push(res.slug)
      }
      continue
    }

    if (op === 'save') {
      try {
        const res = saveMemory(
          workspacePath,
          {
            slug: act.slug || undefined,
            name: String(act.name || act.slug || '').trim(),
            description: String(act.description || '').trim(),
            type: normalizeMemoryType(act.type, 'project'),
            content: String(act.content || act.description || '').trim(),
            why: String(act.why || '').trim(),
            howToApply: String(act.howToApply || '').trim(),
          },
          { respectTombstones: true },
        )
        if (res.skipped) summary.skipped += 1
        else summary.saved.push(res.slug)
      } catch {
        summary.skipped += 1
      }
    }
  }

  saveLastExtractStatus({
    ok: true,
    mode: 'llm',
    workspacePath,
    model: llmConfig.model,
    saved: summary.saved.length,
    deleted: summary.deleted.length,
    forgotten: summary.forgotten.length,
  })
  return summary
}

export async function testLlmConnection(llmConfig) {
  const reply = await callOpenAiCompatibleChat({
    baseUrl: llmConfig.baseUrl,
    apiKey: llmConfig.apiKey,
    model: llmConfig.model,
    timeoutMs: Math.min(15000, llmConfig.timeoutMs || 15000),
    messages: [
      { role: 'system', content: 'Respond with valid JSON: {"ok":true}' },
      { role: 'user', content: 'ping' },
    ],
  })
  return { ok: true, reply: reply.slice(0, 120) }
}
