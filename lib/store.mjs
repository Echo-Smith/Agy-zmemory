/**
 * ZCode-style fine-grained local Markdown project memory store.
 *
 * Implements:
 * - Strict per-project isolation under plugin_data/projects/<slug>/memory/
 * - Two-layer layout: MEMORY.md index + atomic *.md fact files (4 types)
 * - 200-line / 25KB startup load cap with overflow warning
 * - Secret/credential guard (blocks API keys, tokens, private keys)
 * - In-place update & deduplication
 * - SHA-256 tombstones for permanent forgetting
 * - Consolidation & index rebuild
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  MEMORY_TYPES,
  normalizeMemoryType,
  parseFactMarkdown,
  renderMemoryIndex,
  serializeFactMarkdown,
} from './frontmatter.mjs'
import {
  getMemoryFilePath,
  getProjectIndexPath,
  getProjectMemoryDir,
  getProjectTombstonesPath,
  projectSlug,
  sanitizeSlug,
} from './paths.mjs'
import { atomicWriteJson, loadProjectsRegistry, loadSettings, touchProject } from './settings.mjs'

const SECRET_PATTERNS = [
  /-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/i,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z\-_]{30,}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd)\s*[:=]\s*['"]?[A-Za-z0-9_\-./+]{12,}/i,
]

export function containsSecret(text) {
  const s = String(text || '')
  return SECRET_PATTERNS.some((re) => re.test(s))
}

export function contentHash(text) {
  const normalized = String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
  return createHash('sha256').update(normalized).digest('hex')
}

function atomicWriteText(filePath, text) {
  mkdirSync(join(filePath, '..'), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, filePath)
}

export function loadTombstones(workspacePathOrSlug, opts) {
  const filePath = getProjectTombstonesPath(workspacePathOrSlug, opts)
  if (!existsSync(filePath)) return new Set()
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (Array.isArray(parsed)) return new Set(parsed.filter((x) => typeof x === 'string'))
    if (parsed && Array.isArray(parsed.hashes)) return new Set(parsed.hashes)
    return new Set()
  } catch {
    return new Set()
  }
}

export function addTombstone(workspacePathOrSlug, hash, opts) {
  const set = loadTombstones(workspacePathOrSlug, opts)
  set.add(hash)
  const filePath = getProjectTombstonesPath(workspacePathOrSlug, opts)
  atomicWriteJson(filePath, { hashes: [...set], updatedAt: new Date().toISOString() }, 0o600)
}

export function isTombstoned(workspacePathOrSlug, text, opts) {
  const set = loadTombstones(workspacePathOrSlug, opts)
  return set.has(contentHash(text))
}

/**
 * Lists all atomic *.md fact files in a project's memory directory (excluding MEMORY.md).
 */
export function listMemories(workspacePathOrSlug, opts = {}) {
  const { isSlug = false, type = '' } = opts
  const memoryDir = getProjectMemoryDir(workspacePathOrSlug, { isSlug })
  if (!existsSync(memoryDir)) return []

  const files = readdirSync(memoryDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.md') && d.name.toLowerCase() !== 'memory.md')
    .map((d) => d.name)
    .sort()

  const results = []
  for (const file of files) {
    const slug = file.replace(/\.md$/i, '')
    try {
      const raw = readFileSync(join(memoryDir, file), 'utf8')
      const parsed = parseFactMarkdown(raw, slug)
      if (type && parsed.type !== type) continue
      results.push({
        slug,
        file,
        ...parsed,
      })
    } catch {}
  }
  return results
}

/**
 * Rebuilds MEMORY.md cleanly from all atomic fact files on disk.
 */
export function rebuildIndex(workspacePathOrSlug, opts = {}) {
  const { isSlug = false } = opts
  const memoryDir = getProjectMemoryDir(workspacePathOrSlug, { isSlug })
  mkdirSync(memoryDir, { recursive: true })
  const items = listMemories(workspacePathOrSlug, { isSlug })
  const rendered = renderMemoryIndex(items)
  const indexPath = getProjectIndexPath(workspacePathOrSlug, { isSlug })
  atomicWriteText(indexPath, rendered)
  return evaluateIndexBudget(rendered, items.length)
}

export function evaluateIndexBudget(indexText, itemCount = null) {
  const settings = loadSettings()
  const lines = String(indexText || '').split(/\r?\n/)
  // Exclude trailing empty line from split
  const lineCount = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
  const byteSize = Buffer.byteLength(indexText || '', 'utf8')
  const overLines = lineCount > settings.maxIndexLines
  const overBytes = byteSize > settings.maxIndexBytes

  let truncatedText = indexText || ''
  let truncated = false
  if (overLines || overBytes) {
    truncated = true
    const kept = []
    let accBytes = 0
    for (let i = 0; i < Math.min(lineCount, settings.maxIndexLines); i++) {
      const line = lines[i]
      const nextBytes = Buffer.byteLength(`${line}\n`, 'utf8')
      if (accBytes + nextBytes > settings.maxIndexBytes) break
      kept.push(line)
      accBytes += nextBytes
    }
    truncatedText = `${kept.join('\n')}\n`
  }

  const warning = truncated
    ? `MEMORY.md (${lineCount} lines, ${byteSize} bytes) exceeds startup budget (${settings.maxIndexLines} lines / ${settings.maxIndexBytes} bytes); entries beyond the cap are omitted at startup. Run zmemory_consolidate or prune old memories.`
    : ''

  return {
    lineCount,
    byteSize,
    maxIndexLines: settings.maxIndexLines,
    maxIndexBytes: settings.maxIndexBytes,
    truncated,
    warning,
    hash: createHash('sha256').update(truncatedText).digest('hex'),
    text: indexText || '',
    cappedText: truncatedText,
    ...(itemCount !== null ? { itemCount } : {}),
  }
}

export function readIndex(workspacePathOrSlug, opts = {}) {
  const { isSlug = false } = opts
  const indexPath = getProjectIndexPath(workspacePathOrSlug, { isSlug })
  if (!existsSync(indexPath)) {
    const empty = renderMemoryIndex([])
    return {
      exists: false,
      indexPath,
      ...evaluateIndexBudget(empty, 0),
    }
  }
  const raw = readFileSync(indexPath, 'utf8')
  const items = listMemories(workspacePathOrSlug, { isSlug })
  return {
    exists: true,
    indexPath,
    ...evaluateIndexBudget(raw, items.length),
  }
}

export function getMemory(workspacePathOrSlug, slugOrName, opts = {}) {
  const { isSlug = false } = opts
  const memoryDir = getProjectMemoryDir(workspacePathOrSlug, { isSlug })
  const slug = sanitizeSlug(slugOrName)
  if (!slug) return null
  const { filePath } = getMemoryFilePath(memoryDir, slug)
  if (!existsSync(filePath)) return null
  const raw = readFileSync(filePath, 'utf8')
  return {
    slug,
    file: `${slug}.md`,
    filePath,
    ...parseFactMarkdown(raw, slug),
  }
}

export function saveMemory(workspacePathOrSlug, input, opts = {}) {
  const { isSlug = false, respectTombstones = false } = opts
  const name = String(input.name || '').trim()
  const description = String(input.description || '').trim()
  const content = String(input.content || '').trim()
  const why = String(input.why || '').trim()
  const howToApply = String(input.howToApply || '').trim()
  const type = normalizeMemoryType(input.type, 'project')

  if (!name) throw new Error('Memory "name" is required.')
  if (!content && !description) throw new Error('Memory "content" or "description" is required.')

  const combined = `${name}\n${description}\n${content}\n${why}\n${howToApply}`
  if (containsSecret(combined)) {
    throw new Error('Refused to store memory: detected secret/credential pattern.')
  }

  const dedupeKey = content || description
  if (respectTombstones && isTombstoned(workspacePathOrSlug, dedupeKey, { isSlug })) {
    return { skipped: true, reason: 'tombstoned' }
  }

  if (!isSlug && workspacePathOrSlug) {
    touchProject(workspacePathOrSlug)
  }

  const memoryDir = getProjectMemoryDir(workspacePathOrSlug, { isSlug })
  mkdirSync(memoryDir, { recursive: true })

  const { slug, filePath } = getMemoryFilePath(memoryDir, input.slug || name)
  const now = new Date().toISOString()
  let createdAt = now
  let action = 'created'

  if (existsSync(filePath)) {
    const existing = parseFactMarkdown(readFileSync(filePath, 'utf8'), slug)
    createdAt = existing.createdAt || now
    action = 'updated'
  }

  const finalDesc = description || content.split(/\r?\n/)[0].slice(0, 140)
  const finalContent = content || description

  const markdown = serializeFactMarkdown({
    name,
    description: finalDesc,
    type,
    createdAt,
    updatedAt: now,
    content: finalContent,
    why,
    howToApply,
  })

  atomicWriteText(filePath, markdown)
  const budget = rebuildIndex(workspacePathOrSlug, { isSlug })

  return {
    action,
    slug,
    file: `${slug}.md`,
    filePath,
    name,
    description: finalDesc,
    type,
    updatedAt: now,
    budget: {
      lineCount: budget.lineCount,
      byteSize: budget.byteSize,
      maxIndexLines: budget.maxIndexLines,
      maxIndexBytes: budget.maxIndexBytes,
      truncated: budget.truncated,
      warning: budget.warning,
    },
  }
}

export function deleteMemory(workspacePathOrSlug, slugOrName, opts = {}) {
  const { isSlug = false, forget = false } = opts
  const memoryDir = getProjectMemoryDir(workspacePathOrSlug, { isSlug })
  const slug = sanitizeSlug(slugOrName)
  if (!slug) return { deleted: false, reason: 'invalid_slug' }
  const { filePath } = getMemoryFilePath(memoryDir, slug)
  if (!existsSync(filePath)) {
    return { deleted: false, reason: 'not_found', slug }
  }

  const parsed = parseFactMarkdown(readFileSync(filePath, 'utf8'), slug)
  if (forget) {
    if (parsed.content) addTombstone(workspacePathOrSlug, contentHash(parsed.content), { isSlug })
    if (parsed.description) addTombstone(workspacePathOrSlug, contentHash(parsed.description), { isSlug })
  }

  unlinkSync(filePath)
  const budget = rebuildIndex(workspacePathOrSlug, { isSlug })
  return {
    deleted: true,
    forgotten: Boolean(forget),
    slug,
    name: parsed.name,
    budget: {
      lineCount: budget.lineCount,
      byteSize: budget.byteSize,
      truncated: budget.truncated,
    },
  }
}

export function searchMemories(workspacePathOrSlug, opts = {}) {
  const {
    query = '',
    type = '',
    allProjects = false,
    limit = 20,
    isSlug = false,
  } = opts

  const tokens = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)

  const targets = []
  if (allProjects) {
    const registry = loadProjectsRegistry()
    for (const slug of Object.keys(registry)) {
      targets.push({ slug, workspacePath: registry[slug].workspacePath || '', isSlug: true })
    }
  } else {
    const slug = isSlug ? sanitizeSlug(workspacePathOrSlug) : projectSlug(workspacePathOrSlug)
    targets.push({ slug, workspacePath: isSlug ? '' : workspacePathOrSlug, isSlug: true })
  }

  const scored = []
  for (const target of targets) {
    const items = listMemories(target.slug, { isSlug: true, type })
    for (const item of items) {
      if (tokens.length === 0) {
        scored.push({ projectSlug: target.slug, score: 1, ...item })
        continue
      }
      const haystackName = `${item.name} ${item.slug}`.toLowerCase()
      const haystackDesc = item.description.toLowerCase()
      const haystackBody = item.content.toLowerCase()
      let score = 0
      for (const tok of tokens) {
        if (haystackName.includes(tok)) score += 5
        if (haystackDesc.includes(tok)) score += 3
        if (haystackBody.includes(tok)) score += 1
      }
      if (score > 0) {
        scored.push({ projectSlug: target.slug, score, ...item })
      }
    }
  }

  scored.sort((a, b) => b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return scored.slice(0, Math.max(1, Math.min(100, Number(limit) || 20)))
}

/**
 * ZCode-style consolidation pass:
 * - Deduplicates identical-content fact files (keeps most recently updated)
 * - Normalizes malformed frontmatter
 * - Rebuilds MEMORY.md deterministically from disk
 * - Reports budget & hygiene summary
 */
export function consolidateProject(workspacePathOrSlug, opts = {}) {
  const { isSlug = false } = opts
  const memoryDir = getProjectMemoryDir(workspacePathOrSlug, { isSlug })
  mkdirSync(memoryDir, { recursive: true })

  const items = listMemories(workspacePathOrSlug, { isSlug })
  const seenHashes = new Map()
  const removedDuplicates = []

  // Sort newest first so we keep the latest version when deduplicating
  const ordered = [...items].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  for (const item of ordered) {
    const h = contentHash(item.content || item.description)
    if (seenHashes.has(h)) {
      const { filePath } = getMemoryFilePath(memoryDir, item.slug)
      try {
        unlinkSync(filePath)
        removedDuplicates.push({ removed: item.slug, kept: seenHashes.get(h) })
      } catch {}
    } else {
      seenHashes.set(h, item.slug)
    }
  }

  const budget = rebuildIndex(workspacePathOrSlug, { isSlug })
  const finalItems = listMemories(workspacePathOrSlug, { isSlug })
  return {
    totalMemories: finalItems.length,
    removedDuplicates,
    indexRebuilt: true,
    budget: {
      lineCount: budget.lineCount,
      byteSize: budget.byteSize,
      maxIndexLines: budget.maxIndexLines,
      maxIndexBytes: budget.maxIndexBytes,
      truncated: budget.truncated,
      warning: budget.warning,
    },
  }
}

export function getProjectStats(workspacePathOrSlug, opts = {}) {
  const { isSlug = false } = opts
  const slug = isSlug ? sanitizeSlug(workspacePathOrSlug) : projectSlug(workspacePathOrSlug)
  const items = listMemories(slug, { isSlug: true })
  const byType = Object.fromEntries(MEMORY_TYPES.map((t) => [t, 0]))
  for (const item of items) {
    if (byType[item.type] !== undefined) byType[item.type] += 1
  }
  const index = readIndex(slug, { isSlug: true })
  const tombstones = loadTombstones(slug, { isSlug: true })
  const settings = loadSettings()
  const registry = loadProjectsRegistry()

  return {
    projectSlug: slug,
    workspacePath: registry[slug]?.workspacePath || (isSlug ? '' : workspacePathOrSlug || ''),
    projectEnabled: registry[slug]?.enabled !== false,
    globalEnabled: settings.enabled,
    autoExtract: settings.autoExtract,
    memoryDir: getProjectMemoryDir(slug, { isSlug: true }),
    totalMemories: items.length,
    byType,
    tombstoneCount: tombstones.size,
    index: {
      exists: index.exists,
      lineCount: index.lineCount,
      byteSize: index.byteSize,
      maxIndexLines: index.maxIndexLines,
      maxIndexBytes: index.maxIndexBytes,
      truncated: index.truncated,
      warning: index.warning,
      hash: index.hash,
    },
  }
}
