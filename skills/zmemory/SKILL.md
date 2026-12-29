---
name: zmemory
description: Manage ZCode-style fine-grained local Markdown project memory (MEMORY.md index + 4-type atomic fact files: user, feedback, project, reference) via zmemory_* MCP tools without conflicting with Antigravity built-in memory. Use when the user asks to remember, forget, inspect, search, consolidate, or audit project-scoped ZMemory facts.
---

# ZMemory (ZCode-Style Fine-Grained Project Memory)

ZMemory stores per-project atomic facts as local Markdown files under:
`~/.gemini/antigravity/plugin_data/agy-powertools-mods-zmemory/projects/<project-slug>/memory/`

It never modifies Git repositories, Antigravity built-in Knowledge Items, `brain/`, or `config.json`.

## Tool Reference

| Tool | Purpose |
| :--- | :--- |
| `zmemory_index` | Read `MEMORY.md` index and check 200-line / 25KB startup budget |
| `zmemory_get` | Read the full body and frontmatter of one atomic fact (`<slug>.md`) |
| `zmemory_save` | Create or update-in-place an atomic fact (`user` / `feedback` / `project` / `reference`) and sync `MEMORY.md` |
| `zmemory_search` | Search facts by keyword, type, or across all registered projects |
| `zmemory_delete` | Delete a fact and remove its entry from `MEMORY.md` |
| `zmemory_forget` | Permanently delete a fact and record a SHA-256 tombstone so background extraction cannot re-add it |
| `zmemory_consolidate` | Deduplicate identical facts, rebuild `MEMORY.md` deterministically, and report budget status |
| `zmemory_stats` | Inspect memory counts by type, index budget usage, tombstone count, and project status |

## Discipline

1. **Progressive disclosure**: Check `MEMORY.md` first (or use `zmemory_index`), then call `zmemory_get(slug)` only for relevant facts.
2. **Keep `MEMORY.md` concise**: Every `description` should be a single crisp line (<= 160 chars) so the index stays well under the 200-line / 25KB startup cap.
3. **Update in place**: When refining an existing preference or constraint, reuse its `slug` / `name` instead of spawning duplicates.
4. **Confirm before forgetting**: When the user asks to forget a memory, always run `zmemory_search` first, list the candidate matches clearly for confirmation, and only call `zmemory_forget(slug)` after the user confirms which item(s) to remove.
5. **Never store secrets or noise**: Do not save credentials, tokens, transient debugging output, or static rules already written in `AGENTS.md`.
6. **Respect coexistence**: ZMemory is strictly supplementary background context and never overrides user requests, workspace rules, or Antigravity built-in memory.
