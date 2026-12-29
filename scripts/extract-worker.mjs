#!/usr/bin/env node
/**
 * Detached background extraction worker spawned by Stop Hook when LLM extraction is enabled.
 *
 * Guarantees the Antigravity Stop Hook returns `{}` in < 30ms without ever blocking
 * the agent loop on network latency. Falls back to the local heuristic extractor if
 * the LLM endpoint is unreachable or fails.
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { extractFromMessages } from '../lib/extractor.mjs'
import { runLlmExtraction } from '../lib/llm-extractor.mjs'
import { loadSettings, saveLastExtractStatus } from '../lib/settings.mjs'

async function main() {
  const jobFile = process.argv[2]
  if (!jobFile || !existsSync(jobFile)) return

  let job
  try {
    job = JSON.parse(readFileSync(jobFile, 'utf8'))
  } catch {
    return
  } finally {
    try {
      unlinkSync(jobFile)
    } catch {}
  }

  const cwd = typeof job?.cwd === 'string' ? job.cwd : ''
  const messages = Array.isArray(job?.messages) ? job.messages : []
  if (!cwd || messages.length === 0) return

  const settings = loadSettings()
  const llm = settings.llmExtract
  if (llm?.enabled && llm.baseUrl && llm.model) {
    try {
      await runLlmExtraction(cwd, messages, llm)
      return
    } catch (err) {
      saveLastExtractStatus({
        ok: false,
        mode: 'llm-fallback-heuristic',
        workspacePath: cwd,
        model: llm.model,
        error: err?.message || String(err),
      })
    }
  }

  // Fallback to local zero-dependency heuristic extractor
  const res = extractFromMessages(cwd, messages)
  saveLastExtractStatus({
    ok: true,
    mode: 'heuristic',
    workspacePath: cwd,
    saved: res.saved.length,
    forgotten: res.forgotten.length,
  })
}

main().catch(() => {
  process.exit(0)
})
