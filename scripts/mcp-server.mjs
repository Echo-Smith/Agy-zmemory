#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server for agy-powertools-mods-zmemory.
 *
 * Exposes 8 prefixed tools (`zmemory_*`) implementing ZCode's fine-grained
 * local Markdown memory prototype (`MEMORY.md` index + 4-type atomic `*.md` facts).
 * Prefixed naming guarantees zero conflict with Antigravity built-in memory or
 * any other companion plugin.
 */
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { MEMORY_TYPES } from '../lib/frontmatter.mjs'
import {
  consolidateProject,
  deleteMemory,
  getMemory,
  getProjectStats,
  readIndex,
  saveMemory,
  searchMemories,
} from '../lib/store.mjs'

const SERVER_INFO = {
  name: 'agy-powertools-mods-zmemory',
  version: '0.1.0',
}

export const TOOLS = [
  {
    name: 'zmemory_index',
    description:
      'Read the current project ZMemory index (MEMORY.md) with startup line/byte budget status. '
      + 'Use this first for lightweight progressive disclosure before reading individual fact files.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Workspace root path (defaults to current workspace).' },
        full: {
          type: 'boolean',
          description: 'If true, return full uncapped MEMORY.md text; otherwise returns the startup-capped view.',
        },
      },
    },
  },
  {
    name: 'zmemory_get',
    description: 'Read a single fine-grained ZMemory fact file (*.md) by slug or name.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Fact slug or name from MEMORY.md or zmemory_search.' },
        cwd: { type: 'string', description: 'Workspace root path.' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'zmemory_save',
    description:
      'Create or update-in-place a fine-grained ZMemory fact file (*.md) and sync MEMORY.md. '
      + 'Strictly project-isolated. Use one of ZCode’s 4 memory types: user, feedback, project, reference. '
      + 'Never store secrets, tokens, or transient noise.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short concise title for the fact (e.g. "pnpm-only").' },
        description: {
          type: 'string',
          description: 'Single-line summary shown in MEMORY.md index (<= 160 chars).',
        },
        type: {
          type: 'string',
          enum: [...MEMORY_TYPES],
          description: 'Memory category: user | feedback | project | reference.',
        },
        content: { type: 'string', description: 'Detailed fact body in Markdown.' },
        why: { type: 'string', description: 'Optional rationale explaining why this fact matters.' },
        howToApply: { type: 'string', description: 'Optional concrete guidance on when/how to apply it.' },
        slug: { type: 'string', description: 'Optional explicit filename slug for in-place updates.' },
        cwd: { type: 'string', description: 'Workspace root path.' },
      },
      required: ['name', 'type', 'content'],
    },
  },
  {
    name: 'zmemory_search',
    description: 'Search fine-grained ZMemory fact files by keyword and/or type.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Space-separated keywords to match against name, description, and body.' },
        type: {
          type: 'string',
          enum: [...MEMORY_TYPES],
          description: 'Optional filter by memory type.',
        },
        allProjects: {
          type: 'boolean',
          description: 'If true, search across all registered projects instead of only the current workspace.',
        },
        limit: { type: 'integer', description: 'Max results (1-100, default 20).' },
        cwd: { type: 'string', description: 'Workspace root path.' },
      },
    },
  },
  {
    name: 'zmemory_delete',
    description: 'Delete a ZMemory fact file and remove its pointer from MEMORY.md.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Fact slug or name to delete.' },
        cwd: { type: 'string', description: 'Workspace root path.' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'zmemory_forget',
    description:
      'Permanently delete a ZMemory fact file and record a SHA-256 tombstone hash so future '
      + 'background auto-extraction will not reintroduce it.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Fact slug or name to forget permanently.' },
        cwd: { type: 'string', description: 'Workspace root path.' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'zmemory_consolidate',
    description:
      'Run ZCode-style memory consolidation: deduplicate identical fact files, rebuild MEMORY.md '
      + 'deterministically from frontmatter, and report startup budget warnings.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Workspace root path.' },
      },
    },
  },
  {
    name: 'zmemory_stats',
    description:
      'Return current project ZMemory statistics: counts by 4 types, MEMORY.md line/byte budget, '
      + 'tombstone count, and enablement status.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Workspace root path.' },
      },
    },
  },
]

function resolveCwd(args) {
  if (args && typeof args.cwd === 'string' && args.cwd.trim()) return args.cwd.trim()
  if (process.env.WORKSPACE_PATH && process.env.WORKSPACE_PATH.trim()) return process.env.WORKSPACE_PATH.trim()
  return process.cwd()
}

export function handleToolCall(name, args = {}) {
  const cwd = resolveCwd(args)
  switch (name) {
    case 'zmemory_index': {
      const idx = readIndex(cwd)
      return {
        exists: idx.exists,
        indexPath: idx.indexPath,
        itemCount: idx.itemCount ?? 0,
        lineCount: idx.lineCount,
        byteSize: idx.byteSize,
        maxIndexLines: idx.maxIndexLines,
        maxIndexBytes: idx.maxIndexBytes,
        truncated: idx.truncated,
        warning: idx.warning,
        content: args.full ? idx.text : idx.cappedText,
      }
    }
    case 'zmemory_get': {
      const fact = getMemory(cwd, args.slug)
      if (!fact) return { found: false, slug: args.slug }
      return { found: true, ...fact }
    }
    case 'zmemory_save': {
      return saveMemory(cwd, {
        name: args.name,
        description: args.description,
        type: args.type,
        content: args.content,
        why: args.why,
        howToApply: args.howToApply,
        slug: args.slug,
      })
    }
    case 'zmemory_search': {
      const hits = searchMemories(cwd, {
        query: args.query || '',
        type: args.type || '',
        allProjects: Boolean(args.allProjects),
        limit: args.limit || 20,
      })
      return { count: hits.length, results: hits }
    }
    case 'zmemory_delete': {
      return deleteMemory(cwd, args.slug, { forget: false })
    }
    case 'zmemory_forget': {
      return deleteMemory(cwd, args.slug, { forget: true })
    }
    case 'zmemory_consolidate': {
      return consolidateProject(cwd)
    }
    case 'zmemory_stats': {
      return getProjectStats(cwd)
    }
    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

export function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return null
  const { id, method, params } = msg

  // Notifications have no id
  if (id === undefined || id === null) {
    return null
  }

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      }
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      }
    }

    if (method === 'tools/call') {
      const toolName = params?.name
      const toolArgs = params?.arguments || {}
      const output = handleToolCall(toolName, toolArgs)
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          isError: false,
        },
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }
  } catch (err) {
    if (method === 'tools/call') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }],
          isError: true,
        },
      }
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || String(err) },
    }
  }
}

function startStdioServer() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    const response = handleJsonRpcMessage(msg)
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`)
    }
  })
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  startStdioServer()
}
