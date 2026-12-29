/**
 * Settings and project registry persistence with atomic writes and 0600 permissions.
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  getDataRoot,
  getProjectsRegistryPath,
  getSettingsPath,
  normalizeWorkspacePath,
  projectSlug,
} from './paths.mjs'

export const DEFAULT_LLM_EXTRACT = Object.freeze({
  enabled: false,
  baseUrl: '',
  model: '',
  apiKey: '',
  timeoutMs: 25000,
})

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  autoExtract: true,
  injectOnSessionStart: true,
  syncOnCompaction: true,
  maxIndexLines: 200,
  maxIndexBytes: 25 * 1024,
  llmExtract: DEFAULT_LLM_EXTRACT,
})

export function atomicWriteJson(filePath, data, mode = 0o600) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode })
  try {
    chmodSync(tmp, mode)
  } catch {}
  renameSync(tmp, filePath)
}

function normalizeLlmExtract(raw, base = DEFAULT_LLM_EXTRACT) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    baseUrl: typeof src.baseUrl === 'string' ? src.baseUrl.trim().replace(/\/+$/, '') : base.baseUrl,
    model: typeof src.model === 'string' ? src.model.trim() : base.model,
    apiKey: typeof src.apiKey === 'string' ? src.apiKey.trim() : base.apiKey,
    timeoutMs: clampInt(src.timeoutMs, 3000, 120000, base.timeoutMs),
  }
}

export function loadSettings() {
  const filePath = getSettingsPath()
  if (!existsSync(filePath)) {
    return { ...DEFAULT_SETTINGS, llmExtract: { ...DEFAULT_LLM_EXTRACT } }
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_SETTINGS, llmExtract: { ...DEFAULT_LLM_EXTRACT } }
    }
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_SETTINGS.enabled,
      autoExtract: typeof parsed.autoExtract === 'boolean' ? parsed.autoExtract : DEFAULT_SETTINGS.autoExtract,
      injectOnSessionStart:
        typeof parsed.injectOnSessionStart === 'boolean'
          ? parsed.injectOnSessionStart
          : DEFAULT_SETTINGS.injectOnSessionStart,
      syncOnCompaction:
        typeof parsed.syncOnCompaction === 'boolean'
          ? parsed.syncOnCompaction
          : DEFAULT_SETTINGS.syncOnCompaction,
      maxIndexLines: clampInt(parsed.maxIndexLines, 20, 1000, DEFAULT_SETTINGS.maxIndexLines),
      maxIndexBytes: clampInt(parsed.maxIndexBytes, 2048, 256 * 1024, DEFAULT_SETTINGS.maxIndexBytes),
      llmExtract: normalizeLlmExtract(parsed.llmExtract, DEFAULT_LLM_EXTRACT),
    }
  } catch {
    return { ...DEFAULT_SETTINGS, llmExtract: { ...DEFAULT_LLM_EXTRACT } }
  }
}

/**
 * Returns a UI-safe copy of settings with apiKey stripped (exposes hasApiKey boolean only).
 */
export function sanitizeSettingsForUi(settings) {
  const s = settings || loadSettings()
  return {
    ...s,
    llmExtract: {
      enabled: Boolean(s.llmExtract?.enabled),
      baseUrl: s.llmExtract?.baseUrl || '',
      model: s.llmExtract?.model || '',
      timeoutMs: s.llmExtract?.timeoutMs || DEFAULT_LLM_EXTRACT.timeoutMs,
      hasApiKey: Boolean(s.llmExtract?.apiKey),
    },
  }
}

export function saveSettings(patch) {
  const current = loadSettings()
  const llmPatch = patch.llmExtract && typeof patch.llmExtract === 'object' ? patch.llmExtract : null
  const nextLlm = llmPatch
    ? {
        ...current.llmExtract,
        ...(typeof llmPatch.enabled === 'boolean' ? { enabled: llmPatch.enabled } : {}),
        ...(typeof llmPatch.baseUrl === 'string'
          ? { baseUrl: llmPatch.baseUrl.trim().replace(/\/+$/, '') }
          : {}),
        ...(typeof llmPatch.model === 'string' ? { model: llmPatch.model.trim() } : {}),
        // Preserve existing apiKey if omitted or empty string unless clearApiKey is explicitly true
        ...(llmPatch.clearApiKey === true
          ? { apiKey: '' }
          : typeof llmPatch.apiKey === 'string' && llmPatch.apiKey.trim()
            ? { apiKey: llmPatch.apiKey.trim() }
            : {}),
        ...(llmPatch.timeoutMs !== undefined
          ? { timeoutMs: clampInt(llmPatch.timeoutMs, 3000, 120000, current.llmExtract.timeoutMs) }
          : {}),
      }
    : current.llmExtract

  const next = {
    ...current,
    ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
    ...(typeof patch.autoExtract === 'boolean' ? { autoExtract: patch.autoExtract } : {}),
    ...(typeof patch.injectOnSessionStart === 'boolean'
      ? { injectOnSessionStart: patch.injectOnSessionStart }
      : {}),
    ...(typeof patch.syncOnCompaction === 'boolean' ? { syncOnCompaction: patch.syncOnCompaction } : {}),
    ...(patch.maxIndexLines !== undefined
      ? { maxIndexLines: clampInt(patch.maxIndexLines, 20, 1000, current.maxIndexLines) }
      : {}),
    ...(patch.maxIndexBytes !== undefined
      ? { maxIndexBytes: clampInt(patch.maxIndexBytes, 2048, 256 * 1024, current.maxIndexBytes) }
      : {}),
    llmExtract: nextLlm,
  }
  atomicWriteJson(getSettingsPath(), next, 0o600)
  return next
}

export function getLastExtractStatusPath() {
  return join(getDataRoot(), 'last-extract.json')
}

export function saveLastExtractStatus(status) {
  atomicWriteJson(
    getLastExtractStatusPath(),
    { ...status, updatedAt: new Date().toISOString() },
    0o600,
  )
}

export function loadLastExtractStatus() {
  const filePath = getLastExtractStatusPath()
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

export function loadProjectsRegistry() {
  const filePath = getProjectsRegistryPath()
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function saveProjectsRegistry(registry) {
  atomicWriteJson(getProjectsRegistryPath(), registry, 0o600)
}

export function touchProject(workspacePath, extra = {}) {
  const normalized = normalizeWorkspacePath(workspacePath)
  const slug = projectSlug(normalized)
  const registry = loadProjectsRegistry()
  const now = new Date().toISOString()
  const prev = registry[slug] || {}
  registry[slug] = {
    slug,
    workspacePath: normalized || prev.workspacePath || '',
    enabled: typeof prev.enabled === 'boolean' ? prev.enabled : true,
    createdAt: prev.createdAt || now,
    lastAccessedAt: now,
    ...extra,
  }
  saveProjectsRegistry(registry)
  return registry[slug]
}

export function setProjectEnabled(slug, enabled) {
  const registry = loadProjectsRegistry()
  const now = new Date().toISOString()
  const prev = registry[slug] || { slug, workspacePath: '', createdAt: now }
  registry[slug] = {
    ...prev,
    enabled: Boolean(enabled),
    lastAccessedAt: now,
  }
  saveProjectsRegistry(registry)
  return registry[slug]
}

export function isProjectEnabled(workspacePath) {
  const settings = loadSettings()
  if (!settings.enabled) return false
  const slug = projectSlug(workspacePath)
  const registry = loadProjectsRegistry()
  if (registry[slug] && registry[slug].enabled === false) return false
  return true
}

function clampInt(val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}
