/**
 * Path resolution and strict project isolation utilities for agy-powertools-mods-zmemory.
 *
 * Data is stored exclusively under:
 *   ~/.gemini/antigravity/plugin_data/agy-powertools-mods-zmemory/
 * (or overridden via AGY_ZMEMORY_DATA_DIR / PLUGIN_DATA).
 * Never touches Antigravity built-in knowledge/, brain/, config.json, or agy-powertools/.
 */
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

export const PLUGIN_ID = 'agy-powertools-mods-zmemory'

export function getDataRoot() {
  const override = (process.env.AGY_ZMEMORY_DATA_DIR || process.env.PLUGIN_DATA || '').trim()
  if (override) return resolve(override)
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID)
}

export function getSettingsPath() {
  return join(getDataRoot(), 'settings.json')
}

export function getProjectsRegistryPath() {
  return join(getDataRoot(), 'projects.json')
}

export function getProjectsRoot() {
  return join(getDataRoot(), 'projects')
}

export function normalizeWorkspacePath(workspacePath) {
  if (!workspacePath || typeof workspacePath !== 'string') return ''
  const trimmed = workspacePath.trim()
  if (!trimmed) return ''
  const abs = resolve(trimmed)
  try {
    if (existsSync(abs)) return realpathSync(abs)
  } catch {}
  return abs
}

/**
 * Deterministic, collision-resistant, filesystem-safe slug for a workspace path.
 * Mirrors ZCode's per-project isolation under memories/projects/<project>/memory/.
 */
export function projectSlug(workspacePath) {
  const normalized = normalizeWorkspacePath(workspacePath)
  if (!normalized) return 'default-workspace'
  const base = basename(normalized)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'workspace'
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 10)
  return `${base}-${hash}`
}

export function getProjectDir(workspacePathOrSlug, { isSlug = false } = {}) {
  const slug = isSlug ? sanitizeSlug(workspacePathOrSlug) : projectSlug(workspacePathOrSlug)
  return join(getProjectsRoot(), slug)
}

export function getProjectMemoryDir(workspacePathOrSlug, opts) {
  return join(getProjectDir(workspacePathOrSlug, opts), 'memory')
}

export function getProjectIndexPath(workspacePathOrSlug, opts) {
  return join(getProjectMemoryDir(workspacePathOrSlug, opts), 'MEMORY.md')
}

export function getProjectTombstonesPath(workspacePathOrSlug, opts) {
  return join(getProjectDir(workspacePathOrSlug, opts), 'tombstones.json')
}

/**
 * Converts an arbitrary memory name into a safe single-segment filename slug.
 * Prevents path traversal and reserved filenames (like MEMORY.md).
 */
export function sanitizeSlug(input) {
  const raw = String(input || '').trim()
  if (!raw) return ''
  // Keep ASCII alphanumerics + CJK chars converted via hash fallback if non-ASCII only
  const ascii = raw
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)

  if (ascii && ascii !== 'memory') return ascii

  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 10)
  return `fact-${hash}`
}

export function getMemoryFilePath(memoryDir, slug) {
  const safe = sanitizeSlug(slug)
  if (!safe || safe === 'memory') {
    throw new Error(`Invalid memory slug: ${slug}`)
  }
  const full = resolve(memoryDir, `${safe}.md`)
  const root = resolve(memoryDir)
  if (!full.startsWith(`${root}/`) && !full.startsWith(`${root}\\`)) {
    throw new Error(`Path traversal rejected for slug: ${slug}`)
  }
  return { slug: safe, filePath: full }
}
