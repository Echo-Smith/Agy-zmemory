/**
 * Zero-dependency YAML frontmatter and MEMORY.md index parser/serializer.
 *
 * Follows ZCode's atomic Markdown fact format:
 *   ---
 *   name: pnpm-only
 *   description: Use pnpm for all package management in this repo
 *   type: project
 *   createdAt: 2026-12-29T12:00:00.000Z
 *   updatedAt: 2026-12-29T12:00:00.000Z
 *   ---
 *
 *   <body markdown>
 *
 * And single-line MEMORY.md index format:
 *   - [pnpm-only](pnpm-only.md) — Use pnpm for all package management in this repo
 */

export const MEMORY_TYPES = Object.freeze(['user', 'feedback', 'project', 'reference'])

export function isValidMemoryType(type) {
  return MEMORY_TYPES.includes(type)
}

export function normalizeMemoryType(type, fallback = 'project') {
  const t = String(type || '').trim().toLowerCase()
  return isValidMemoryType(t) ? t : fallback
}

function escapeYamlScalar(value) {
  const s = String(value ?? '').replace(/\r?\n/g, ' ').trim()
  if (!s) return '""'
  if (/[:#[\]{}&*!|>'"%@`,?]/.test(s) || /^\s|\s$/.test(s)) {
    return JSON.stringify(s)
  }
  return s
}

function unquoteYamlScalar(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s)
    } catch {
      return s.slice(1, -1)
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'")
  }
  return s
}

export function serializeFactMarkdown({
  name,
  description,
  type,
  createdAt,
  updatedAt,
  content,
  why,
  howToApply,
}) {
  const now = new Date().toISOString()
  const lines = [
    '---',
    `name: ${escapeYamlScalar(name)}`,
    `description: ${escapeYamlScalar(description)}`,
    `type: ${normalizeMemoryType(type)}`,
    `createdAt: ${escapeYamlScalar(createdAt || now)}`,
    `updatedAt: ${escapeYamlScalar(updatedAt || now)}`,
    '---',
    '',
  ]

  const bodyParts = []
  const cleanContent = String(content || '').trim()
  if (cleanContent) bodyParts.push(cleanContent)

  const cleanWhy = String(why || '').trim()
  if (cleanWhy && !cleanContent.includes('**Why:**')) {
    bodyParts.push(`**Why:** ${cleanWhy}`)
  }

  const cleanHow = String(howToApply || '').trim()
  if (cleanHow && !cleanContent.includes('**How to apply:**')) {
    bodyParts.push(`**How to apply:** ${cleanHow}`)
  }

  lines.push(bodyParts.join('\n\n'))
  return `${lines.join('\n').trimEnd()}\n`
}

export function parseFactMarkdown(rawText, fallbackSlug = '') {
  const text = String(rawText || '')
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) {
    const body = text.trim()
    const firstLine = body.split(/\r?\n/)[0] || fallbackSlug
    return {
      name: fallbackSlug || firstLine.slice(0, 60),
      description: firstLine.slice(0, 160),
      type: 'project',
      createdAt: '',
      updatedAt: '',
      content: body,
    }
  }

  const front = match[1]
  const body = match[2].trim()
  const meta = {}
  for (const line of front.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const val = unquoteYamlScalar(line.slice(idx + 1))
    meta[key] = val
  }

  return {
    name: meta.name || fallbackSlug,
    description: meta.description || body.split(/\r?\n/)[0]?.slice(0, 160) || '',
    type: normalizeMemoryType(meta.type, 'project'),
    createdAt: meta.createdAt || '',
    updatedAt: meta.updatedAt || '',
    content: body,
  }
}

const MAX_INDEX_DESC_CHARS = 160

/**
 * Formats one concise single-line MEMORY.md entry pointing to `<slug>.md`.
 */
export function formatIndexEntry({ slug, name, description, type }) {
  const label = String(name || slug).replace(/[\[\]\r\n]/g, '').trim() || slug
  const cleanDesc = String(description || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_INDEX_DESC_CHARS)
  const tag = isValidMemoryType(type) ? `[${type}] ` : ''
  return `- [${label}](${slug}.md) — ${tag}${cleanDesc}`.trimEnd()
}

/**
 * Renders the full MEMORY.md index grouped in deterministic order by ZCode's 4 types.
 */
export function renderMemoryIndex(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return '# Project Memory Index\n\n_No memories saved yet._\n'
  }

  const typeOrder = { user: 0, feedback: 1, project: 2, reference: 3 }
  const sorted = [...entries].sort((a, b) => {
    const ta = typeOrder[a.type] ?? 9
    const tb = typeOrder[b.type] ?? 9
    if (ta !== tb) return ta - tb
    return String(a.slug).localeCompare(String(b.slug))
  })

  const lines = ['# Project Memory Index', '']
  for (const entry of sorted) {
    lines.push(formatIndexEntry(entry))
  }
  return `${lines.join('\n')}\n`
}

/**
 * Parses single-line entries from MEMORY.md.
 */
export function parseMemoryIndex(indexText) {
  const entries = []
  for (const line of String(indexText || '').split(/\r?\n/)) {
    const m = line.match(/^\s*-\s+\[([^\]]+)\]\(([^)]+\.md)\)\s*(?:—|--|-)\s*(.*)$/)
    if (!m) continue
    const name = m[1].trim()
    const file = m[2].trim()
    const slug = file.replace(/\.md$/i, '')
    let desc = m[3].trim()
    let type = 'project'
    const tagMatch = desc.match(/^\[(user|feedback|project|reference)\]\s*(.*)$/i)
    if (tagMatch) {
      type = tagMatch[1].toLowerCase()
      desc = tagMatch[2].trim()
    }
    entries.push({ slug, file, name, type, description: desc })
  }
  return entries
}
