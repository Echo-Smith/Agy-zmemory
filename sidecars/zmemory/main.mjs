#!/usr/bin/env node
/**
 * Loopback Sidecar HTTP server & Occam's Razor Web UI for agy-powertools-mods-zmemory.
 *
 * Strictly follows Antigravity Sidecar & COMPANION_PLUGINS.md guidelines:
 * - Listens on ANTIGRAVITY_SIDECAR_WEB_PORT (fallback SIDECAR_PORT / PORT / 0) on 127.0.0.1.
 * - Serves Antigravity's sidecar_sdk/preload.js at /preload.js.
 * - Enforces timing-safe ANTIGRAVITY_SIDECAR_UI_TOKEN auth on /api/* when configured.
 * - Zero external dependencies, no raw HTML injection or eval in the Web UI.
 * - All DOM roots carry data-agy-ext-root="agy-powertools-mods-zmemory"
 *   and all CSS classes use the .ptmod-zmemory-* prefix.
 */
import { timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, URL } from 'node:url'
import { testLlmConnection } from '../../lib/llm-extractor.mjs'
import { getDataRoot, PLUGIN_ID } from '../../lib/paths.mjs'
import {
  loadLastExtractStatus,
  loadProjectsRegistry,
  loadSettings,
  sanitizeSettingsForUi,
  saveSettings,
  setProjectEnabled,
} from '../../lib/settings.mjs'
import {
  consolidateProject,
  deleteMemory,
  getProjectStats,
  listMemories,
  readIndex,
  saveMemory,
  searchMemories,
} from '../../lib/store.mjs'

const VERSION = process.env.AGY_ZMEMORY_VERSION || '0.1.0'
const MAX_BODY_BYTES = 256 * 1024

function findPreloadJs(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR &&
      join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ].filter(Boolean)
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return readFileSync(p, 'utf8')
      } catch {}
    }
  }
  return ''
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(req) {
  let raw = ''
  let bytes = 0
  for await (const chunk of req) {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    bytes += Buffer.byteLength(str, 'utf8')
    if (bytes > MAX_BODY_BYTES) throw new Error('Payload too large')
    raw += str
  }
  if (!raw.trim()) return {}
  return JSON.parse(raw)
}

function isAllowedLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false
  const host = hostHeader.trim().toLowerCase()
  return (
    /^127\.0\.0\.1(?::\d{1,5})?$/.test(host) ||
    /^localhost(?::\d{1,5})?$/.test(host) ||
    /^\[::1\](?::\d{1,5})?$/.test(host)
  )
}

function parseCookies(cookieHeader) {
  const out = {}
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = decodeURIComponent(v)
  }
  return out
}

function tokenEquals(provided, expected) {
  if (!expected || !provided) return false
  const a = Buffer.from(String(provided), 'utf8')
  const b = Buffer.from(String(expected), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function isAuthorized(req, url, token) {
  // Fail-closed: reject all protected requests if no token is configured
  if (!token) return false
  const rawHeader = req.headers['x-sidecar-token']
  const headerToken = String(Array.isArray(rawHeader) ? rawHeader[0] : rawHeader || '')
  const queryToken = String(url.searchParams.get('token') || '')
  const cookies = parseCookies(req.headers.cookie)
  const cookieToken = String(cookies.zmemory_token || '')

  return (
    tokenEquals(headerToken, token) ||
    tokenEquals(queryToken, token) ||
    tokenEquals(cookieToken, token)
  )
}

function renderHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ZMemory</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      --zm-bg: var(--vscode-editor-background, var(--agy-bg, #0f172a));
      --zm-surface: var(--vscode-sideBar-background, var(--agy-surface, #162033));
      --zm-hover: var(--vscode-list-hoverBackground, rgba(148, 163, 184, 0.08));
      --zm-border: var(--vscode-panel-border, var(--agy-border, rgba(148, 163, 184, 0.16)));
      --zm-fg: var(--vscode-foreground, var(--agy-fg, #e2e8f0));
      --zm-muted: var(--vscode-descriptionForeground, var(--agy-muted, #94a3b8));
      --zm-accent: var(--vscode-button-background, var(--agy-accent, #38bdf8));
      --zm-accent-fg: var(--vscode-button-foreground, #0f172a);
      --zm-user: #34d399;
      --zm-feedback: #fb923c;
      --zm-project: #38bdf8;
      --zm-reference: #94a3b8;
      --zm-danger: #f87171;
      --zm-warn: #fbbf24;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html, body { height: 100%; margin: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12.5px;
      background: var(--zm-bg);
      color: var(--zm-fg);
      line-height: 1.45;
      overflow: hidden;
    }
    .ptmod-zmemory-shell {
      display: flex; flex-direction: column; height: 100vh; position: relative;
    }
    .ptmod-zmemory-topbar {
      display: flex; align-items: center; gap: 6px; padding: 8px 10px;
      border-bottom: 1px solid var(--zm-border); flex-shrink: 0;
    }
    .ptmod-zmemory-select {
      flex: 1; min-width: 0; background: transparent; color: var(--zm-fg);
      border: 1px solid var(--zm-border); border-radius: 6px;
      padding: 4px 6px; font-size: 12px; font-weight: 500; font-family: inherit;
    }
    .ptmod-zmemory-pill {
      display: inline-flex; align-items: center; gap: 5px;
      background: transparent; color: var(--zm-muted); border: 1px solid var(--zm-border);
      border-radius: 999px; padding: 3px 8px; font-size: 11px; cursor: pointer; white-space: nowrap;
    }
    .ptmod-zmemory-pill[data-on="true"] { color: var(--zm-fg); }
    .ptmod-zmemory-iconbtn {
      width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center;
      background: transparent; color: var(--zm-fg); border: 1px solid var(--zm-border);
      border-radius: 6px; cursor: pointer; font-size: 14px; line-height: 1; flex-shrink: 0;
    }
    .ptmod-zmemory-iconbtn:hover, .ptmod-zmemory-pill:hover { background: var(--zm-hover); }
    .ptmod-zmemory-iconbtn[data-active="true"] {
      background: var(--zm-accent); color: var(--zm-accent-fg); border-color: transparent;
    }
    .ptmod-zmemory-filterbar {
      display: flex; align-items: center; gap: 6px; padding: 6px 10px;
      border-bottom: 1px solid var(--zm-border); flex-shrink: 0; flex-wrap: wrap;
    }
    .ptmod-zmemory-search {
      flex: 1; min-width: 80px; background: var(--zm-surface); color: var(--zm-fg);
      border: 1px solid var(--zm-border); border-radius: 6px; padding: 4px 8px; font-size: 12px;
      font-family: inherit; outline: none;
    }
    .ptmod-zmemory-search:focus { border-color: var(--zm-accent); }
    .ptmod-zmemory-chips { display: flex; gap: 2px; flex-shrink: 0; }
    .ptmod-zmemory-chip {
      background: transparent; color: var(--zm-muted); border: 1px solid transparent;
      border-radius: 5px; padding: 3px 6px; font-size: 11px; cursor: pointer;
    }
    .ptmod-zmemory-chip:hover { color: var(--zm-fg); background: var(--zm-hover); }
    .ptmod-zmemory-chip[data-active="true"] {
      color: var(--zm-fg); background: var(--zm-surface); border-color: var(--zm-border); font-weight: 600;
    }
    .ptmod-zmemory-body {
      flex: 1; overflow-y: auto; padding: 0;
    }
    .ptmod-zmemory-composer {
      padding: 10px; border-bottom: 1px solid var(--zm-border); background: var(--zm-surface);
    }
    .ptmod-zmemory-formrow { display: flex; gap: 6px; margin-bottom: 6px; }
    .ptmod-zmemory-input, .ptmod-zmemory-textarea {
      width: 100%; background: var(--zm-bg); color: var(--zm-fg);
      border: 1px solid var(--zm-border); border-radius: 6px;
      padding: 5px 8px; font-size: 12px; font-family: inherit; outline: none;
    }
    .ptmod-zmemory-textarea { min-height: 68px; resize: vertical; }
    .ptmod-zmemory-row {
      border-bottom: 1px solid var(--zm-border);
    }
    .ptmod-zmemory-rowhead {
      display: flex; align-items: center; gap: 8px; width: 100%; text-align: left;
      background: transparent; color: var(--zm-fg); border: 0; padding: 8px 10px;
      cursor: pointer; font-family: inherit; font-size: 12.5px;
    }
    .ptmod-zmemory-rowhead:hover { background: var(--zm-hover); }
    .ptmod-zmemory-dot {
      width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
    }
    .ptmod-zmemory-dot[data-type="user"] { background: var(--zm-user); }
    .ptmod-zmemory-dot[data-type="feedback"] { background: var(--zm-feedback); }
    .ptmod-zmemory-dot[data-type="project"] { background: var(--zm-project); }
    .ptmod-zmemory-dot[data-type="reference"] { background: var(--zm-reference); }
    .ptmod-zmemory-rowtext {
      flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .ptmod-zmemory-rowname { font-weight: 600; }
    .ptmod-zmemory-rowdesc { color: var(--zm-muted); }
    .ptmod-zmemory-detail {
      padding: 0 10px 10px 25px;
    }
    .ptmod-zmemory-pre {
      margin: 0 0 8px; padding: 8px; border-radius: 6px;
      background: var(--zm-surface); border: 1px solid var(--zm-border);
      white-space: pre-wrap; word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
    }
    .ptmod-zmemory-actions {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    }
    .ptmod-zmemory-linkbtn {
      background: transparent; color: var(--zm-muted); border: 1px solid var(--zm-border);
      border-radius: 5px; padding: 2px 8px; font-size: 11px; cursor: pointer;
    }
    .ptmod-zmemory-linkbtn:hover { color: var(--zm-fg); background: var(--zm-hover); }
    .ptmod-zmemory-linkbtn-primary {
      background: var(--zm-accent); color: var(--zm-accent-fg); border-color: transparent; font-weight: 600;
    }
    .ptmod-zmemory-linkbtn-danger { color: var(--zm-danger); border-color: rgba(248, 113, 113, 0.35); }
    .ptmod-zmemory-linkbtn-warn { color: var(--zm-warn); border-color: rgba(251, 191, 36, 0.45); }
    .ptmod-zmemory-empty {
      padding: 28px 16px; text-align: center; color: var(--zm-muted); font-size: 12px;
    }
    .ptmod-zmemory-rawbox { padding: 10px; }
    .ptmod-zmemory-warn {
      margin-bottom: 8px; padding: 6px 8px; border-radius: 6px;
      border: 1px solid rgba(251, 191, 36, 0.4); color: var(--zm-warn); font-size: 11.5px;
    }
    .ptmod-zmemory-footer {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 6px 10px; border-top: 1px solid var(--zm-border);
      font-size: 11px; color: var(--zm-muted); flex-shrink: 0;
    }
    .ptmod-zmemory-settings {
      padding: 12px 14px; display: flex; flex-direction: column; gap: 14px;
    }
    .ptmod-zmemory-settings-head {
      display: flex; align-items: center; gap: 8px;
      padding-bottom: 10px; border-bottom: 1px solid var(--zm-border);
    }
    .ptmod-zmemory-settings-title { font-size: 13.5px; font-weight: 600; margin: 0; }
    .ptmod-zmemory-section {
      display: flex; flex-direction: column; gap: 8px;
      padding-bottom: 12px; border-bottom: 1px solid var(--zm-border);
    }
    .ptmod-zmemory-section:last-child { border-bottom: 0; padding-bottom: 0; }
    .ptmod-zmemory-sec-title { font-size: 12px; font-weight: 600; color: var(--zm-muted); margin: 0; }
    .ptmod-zmemory-field { display: flex; flex-direction: column; gap: 4px; }
    .ptmod-zmemory-label { font-size: 11.5px; color: var(--zm-muted); }
    .ptmod-zmemory-toggle {
      display: flex; align-items: center; gap: 8px;
      font-size: 12.5px; cursor: pointer;
    }
    .ptmod-zmemory-meta {
      font-size: 11.5px; color: var(--zm-muted); word-break: break-all;
    }
    .ptmod-zmemory-err { color: var(--zm-danger); font-size: 11.5px; margin-top: 4px; }
  </style>
</head>
<body>
  <div class="ptmod-zmemory-shell" data-agy-ext-root="agy-powertools-mods-zmemory">
    <header class="ptmod-zmemory-topbar">
      <select id="zm-project-select" class="ptmod-zmemory-select" aria-label="选择项目"></select>
      <button id="zm-project-toggle" class="ptmod-zmemory-pill" type="button" title="切换当前项目记忆开关"></button>
      <button id="zm-add-btn" class="ptmod-zmemory-iconbtn" type="button" title="新建记忆 (n)">+</button>
      <button id="zm-settings-btn" class="ptmod-zmemory-iconbtn" type="button" title="设置">⚙</button>
    </header>

    <div id="zm-filterbar" class="ptmod-zmemory-filterbar">
      <input id="zm-search" class="ptmod-zmemory-search" type="search" placeholder="过滤记忆… ( / )" />
      <div class="ptmod-zmemory-chips" id="zm-chips"></div>
    </div>

    <main id="zm-body" class="ptmod-zmemory-body"></main>

    <footer id="zm-footer" class="ptmod-zmemory-footer">
      <span id="zm-budget-text">加载中…</span>
      <div class="ptmod-zmemory-actions">
        <button id="zm-raw-btn" class="ptmod-zmemory-linkbtn" type="button">MEMORY.md</button>
        <button id="zm-consolidate-btn" class="ptmod-zmemory-linkbtn" type="button">整理</button>
      </div>
    </footer>
  </div>

  <script>
    (function () {
      const urlParams = new URLSearchParams(window.location.search);
      const UI_TOKEN = urlParams.get('token') || '';
      if (UI_TOKEN && window.history && typeof window.history.replaceState === 'function') {
        urlParams.delete('token');
        const cleanQuery = urlParams.toString();
        const cleanUrl = window.location.pathname + (cleanQuery ? '?' + cleanQuery : '') + window.location.hash;
        window.history.replaceState(null, '', cleanUrl);
      }
      const TYPE_CHIPS = [
        { id: '', label: '全部', title: '显示全部记忆' },
        { id: 'user', label: '偏好', title: '用户习惯与偏好 (user)' },
        { id: 'feedback', label: '反馈', title: '对 Agent 的纠偏与反馈 (feedback)' },
        { id: 'project', label: '项目', title: '项目目标与约束 (project)' },
        { id: 'reference', label: '参考', title: '外部文档与链接参考 (reference)' },
      ];

      const state = {
        projects: [],
        dataRoot: '',
        activeSlug: '',
        memories: [],
        indexInfo: null,
        settings: null,
        typeFilter: '',
        query: '',
        expandedSlug: '',
        composerOpen: false,
        editingItem: null,
        showRaw: false,
        settingsOpen: false,
        errorText: '',
      };

      const projectSelect = document.getElementById('zm-project-select');
      const projectToggle = document.getElementById('zm-project-toggle');
      const addBtn = document.getElementById('zm-add-btn');
      const settingsBtn = document.getElementById('zm-settings-btn');
      const filterBar = document.getElementById('zm-filterbar');
      const searchInput = document.getElementById('zm-search');
      const chipsEl = document.getElementById('zm-chips');
      const bodyEl = document.getElementById('zm-body');
      const footerEl = document.getElementById('zm-footer');
      const budgetText = document.getElementById('zm-budget-text');
      const rawBtn = document.getElementById('zm-raw-btn');
      const consolidateBtn = document.getElementById('zm-consolidate-btn');

      function el(tag, attrs, children) {
        const node = document.createElement(tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            if (k === 'className') node.className = v;
            else if (k === 'textContent') node.textContent = v;
            else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
            else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
          }
        }
        if (Array.isArray(children)) {
          for (const child of children) {
            if (typeof child === 'string') node.appendChild(document.createTextNode(child));
            else if (child) node.appendChild(child);
          }
        }
        return node;
      }

      async function api(path, opts) {
        const nextOpts = Object.assign({}, opts);
        nextOpts.headers = Object.assign({}, (opts && opts.headers) || {});
        if (UI_TOKEN) nextOpts.headers['x-sidecar-token'] = UI_TOKEN;
        const res = await fetch(path, nextOpts);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      }

      function shortProjectLabel(p) {
        const raw = p.workspacePath || p.projectSlug;
        const parts = raw.split(/[\\\\/]/).filter(Boolean);
        return parts.length > 0 ? parts[parts.length - 1] : raw;
      }

      function activeProject() {
        return state.projects.find((p) => p.projectSlug === state.activeSlug) || null;
      }

      async function refreshAll() {
        const [projData, settingsData] = await Promise.all([
          api('/api/projects'),
          api('/api/settings'),
        ]);
        state.projects = projData.projects || [];
        state.dataRoot = projData.dataRoot || '';
        state.settings = settingsData;

        if (state.projects.length === 0) {
          state.activeSlug = '';
          state.memories = [];
          state.indexInfo = null;
        } else {
          if (!state.activeSlug || !state.projects.some((p) => p.projectSlug === state.activeSlug)) {
            state.activeSlug = state.projects[0].projectSlug;
          }
          await loadActiveProjectData();
        }
        render();
      }

      async function loadActiveProjectData() {
        if (!state.activeSlug) return;
        const params = new URLSearchParams();
        if (state.typeFilter) params.set('type', state.typeFilter);
        if (state.query.trim()) params.set('q', state.query.trim());
        const [memData, idxData] = await Promise.all([
          api('/api/projects/' + encodeURIComponent(state.activeSlug) + '/memories?' + params.toString()),
          api('/api/projects/' + encodeURIComponent(state.activeSlug) + '/index'),
        ]);
        state.memories = memData.memories || [];
        state.indexInfo = idxData;
      }

      function renderTopbar() {
        projectSelect.textContent = '';
        if (state.projects.length === 0) {
          projectSelect.appendChild(el('option', { value: '', textContent: '暂无已记录项目' }));
          projectToggle.hidden = true;
        } else {
          for (const p of state.projects) {
            const opt = el('option', {
              value: p.projectSlug,
              textContent: shortProjectLabel(p) + ' (' + p.totalMemories + ')',
            });
            if (p.projectSlug === state.activeSlug) opt.selected = true;
            projectSelect.appendChild(opt);
          }
          const proj = activeProject();
          projectToggle.hidden = false;
          const on = Boolean(proj && proj.projectEnabled);
          projectToggle.setAttribute('data-on', String(on));
          projectToggle.textContent = on ? '● 已启用' : '○ 已暂停';
        }
        addBtn.setAttribute('data-active', String(state.composerOpen));
        settingsBtn.setAttribute('data-active', String(state.settingsOpen));
      }

      function renderChips() {
        filterBar.hidden = state.settingsOpen || state.showRaw || !state.activeSlug;
        chipsEl.textContent = '';
        for (const c of TYPE_CHIPS) {
          const children = [];
          if (c.id) {
            children.push(el('span', { className: 'ptmod-zmemory-dot', 'data-type': c.id, style: 'display:inline-block;margin-right:4px;vertical-align:middle' }));
          }
          children.push(c.label);
          chipsEl.appendChild(el('button', {
            className: 'ptmod-zmemory-chip',
            type: 'button',
            title: c.title,
            'data-active': String(state.typeFilter === c.id),
            onClick: async () => {
              state.typeFilter = c.id;
              await loadActiveProjectData();
              render();
            },
          }, children));
        }
      }

      function renderComposer() {
        const editing = state.editingItem;
        const needsWorkspace = !state.activeSlug;
        const wsIn = needsWorkspace
          ? el('input', {
              className: 'ptmod-zmemory-input',
              placeholder: '工作区路径（留空则保存到 default-workspace）',
              value: '',
            })
          : null;
        const nameIn = el('input', {
          className: 'ptmod-zmemory-input',
          placeholder: '标题（如 pnpm-only）',
          value: editing ? editing.name : '',
        });
        const typeIn = el('select', { className: 'ptmod-zmemory-select', style: 'flex:0 0 118px' }, [
          el('option', { value: 'project', textContent: '项目 (project)' }),
          el('option', { value: 'feedback', textContent: '反馈 (feedback)' }),
          el('option', { value: 'user', textContent: '偏好 (user)' }),
          el('option', { value: 'reference', textContent: '参考 (reference)' }),
        ]);
        typeIn.value = editing ? editing.type : 'project';

        const descIn = el('input', {
          className: 'ptmod-zmemory-input',
          placeholder: '一句话摘要（可选，展示在 MEMORY.md 索引行）',
          value: editing ? editing.description : '',
        });
        const bodyIn = el('textarea', {
          className: 'ptmod-zmemory-textarea',
          placeholder: '详细规则或背景（禁止填写 API Key / Token）',
        });
        bodyIn.value = editing ? editing.content : '';

        const errEl = state.errorText ? el('div', { className: 'ptmod-zmemory-err', textContent: state.errorText }) : null;

        const saveAction = async () => {
          state.errorText = '';
          if (!nameIn.value.trim() || !bodyIn.value.trim()) {
            state.errorText = '标题和内容不能为空';
            render();
            return;
          }
          try {
            if (state.activeSlug) {
              await api('/api/projects/' + encodeURIComponent(state.activeSlug) + '/memories', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  slug: editing ? editing.slug : undefined,
                  name: nameIn.value.trim(),
                  description: descIn.value.trim(),
                  type: typeIn.value,
                  content: bodyIn.value.trim(),
                }),
              });
            } else {
              const created = await api('/api/memories', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  workspacePath: wsIn ? wsIn.value.trim() : '',
                  name: nameIn.value.trim(),
                  description: descIn.value.trim(),
                  type: typeIn.value,
                  content: bodyIn.value.trim(),
                }),
              });
              if (created && created.projectSlug) state.activeSlug = created.projectSlug;
            }
            state.composerOpen = false;
            state.editingItem = null;
            await refreshAll();
          } catch (e) {
            state.errorText = e.message || String(e);
            render();
          }
        };

        return el('div', { className: 'ptmod-zmemory-composer' }, [
          wsIn ? el('div', { className: 'ptmod-zmemory-formrow' }, [wsIn]) : null,
          el('div', { className: 'ptmod-zmemory-formrow' }, [nameIn, typeIn]),
          el('div', { className: 'ptmod-zmemory-formrow' }, [descIn]),
          bodyIn,
          errEl,
          el('div', { className: 'ptmod-zmemory-actions', style: 'margin-top:6px' }, [
            el('button', {
              className: 'ptmod-zmemory-linkbtn ptmod-zmemory-linkbtn-primary',
              type: 'button',
              textContent: editing ? '保存修改' : '保存',
              onClick: saveAction,
            }),
            el('button', {
              className: 'ptmod-zmemory-linkbtn',
              type: 'button',
              textContent: '取消',
              onClick: () => {
                state.composerOpen = false;
                state.editingItem = null;
                state.errorText = '';
                render();
              },
            }),
          ]),
        ]);
      }

      function renderBody() {
        bodyEl.textContent = '';

        if (state.settingsOpen) {
          bodyEl.appendChild(renderSettingsView());
          return;
        }

        if (state.composerOpen) {
          bodyEl.appendChild(renderComposer());
        }

        if (!state.activeSlug) {
          if (!state.composerOpen) {
            bodyEl.appendChild(el('div', { className: 'ptmod-zmemory-empty' }, [
              el('div', { textContent: '当前暂无项目记忆。对话中说“记住：…”或点击下方按钮新建。' }),
              el('div', { style: 'margin-top:10px' }, [
                el('button', {
                  className: 'ptmod-zmemory-linkbtn ptmod-zmemory-linkbtn-primary',
                  type: 'button',
                  textContent: '+ 新建第一条记忆',
                  onClick: () => {
                    state.composerOpen = true;
                    state.editingItem = null;
                    state.errorText = '';
                    render();
                  },
                }),
              ]),
            ]));
          }
          return;
        }

        if (state.showRaw) {
          const idx = state.indexInfo || { text: '', warning: '' };
          bodyEl.appendChild(el('div', { className: 'ptmod-zmemory-rawbox' }, [
            idx.warning ? el('div', { className: 'ptmod-zmemory-warn', textContent: idx.warning }) : null,
            el('pre', { className: 'ptmod-zmemory-pre', textContent: idx.text || '' }),
          ]));
          return;
        }

        if (state.memories.length === 0) {
          bodyEl.appendChild(el('div', {
            className: 'ptmod-zmemory-empty',
            textContent: state.query || state.typeFilter ? '没有匹配的记忆条目' : '该项目还没有记忆条目，点击右上角 + 添加',
          }));
          return;
        }

        for (const item of state.memories) {
          const expanded = state.expandedSlug === item.slug;
          const row = el('div', { className: 'ptmod-zmemory-row' }, [
            el('button', {
              className: 'ptmod-zmemory-rowhead',
              type: 'button',
              'aria-expanded': String(expanded),
              onClick: () => {
                state.expandedSlug = expanded ? '' : item.slug;
                render();
              },
            }, [
              el('span', { className: 'ptmod-zmemory-dot', 'data-type': item.type, title: item.type }),
              el('span', { className: 'ptmod-zmemory-rowtext' }, [
                el('span', { className: 'ptmod-zmemory-rowname', textContent: item.name }),
                item.description
                  ? el('span', { className: 'ptmod-zmemory-rowdesc', textContent: ' — ' + item.description })
                  : null,
              ]),
            ]),
          ]);

          if (expanded) {
            row.appendChild(el('div', { className: 'ptmod-zmemory-detail' }, [
              el('pre', { className: 'ptmod-zmemory-pre', textContent: item.content }),
              el('div', { className: 'ptmod-zmemory-actions' }, [
                el('button', {
                  className: 'ptmod-zmemory-linkbtn',
                  type: 'button',
                  textContent: '编辑',
                  onClick: () => {
                    state.editingItem = item;
                    state.composerOpen = true;
                    state.showRaw = false;
                    state.errorText = '';
                    render();
                  },
                }),
                el('button', {
                  className: 'ptmod-zmemory-linkbtn',
                  type: 'button',
                  textContent: '删除',
                  onClick: async () => {
                    await api('/api/projects/' + encodeURIComponent(state.activeSlug) + '/memories/' + encodeURIComponent(item.slug), { method: 'DELETE' });
                    if (state.expandedSlug === item.slug) state.expandedSlug = '';
                    await refreshAll();
                  },
                }),
                el('button', {
                  className: 'ptmod-zmemory-linkbtn ptmod-zmemory-linkbtn-danger',
                  type: 'button',
                  textContent: '永久遗忘',
                  onClick: async () => {
                    await api('/api/projects/' + encodeURIComponent(state.activeSlug) + '/memories/' + encodeURIComponent(item.slug) + '?forget=1', { method: 'DELETE' });
                    if (state.expandedSlug === item.slug) state.expandedSlug = '';
                    await refreshAll();
                  },
                }),
              ]),
            ]));
          }

          bodyEl.appendChild(row);
        }
      }

      function renderFooter() {
        footerEl.hidden = state.settingsOpen;
        if (state.settingsOpen) return;
        const idx = state.indexInfo;
        if (!idx) {
          budgetText.textContent = '0 / 200 行';
          rawBtn.hidden = true;
          consolidateBtn.hidden = true;
          return;
        }
        rawBtn.hidden = false;
        consolidateBtn.hidden = false;
        rawBtn.textContent = state.showRaw ? '返回列表' : 'MEMORY.md';

        const ratio = idx.lineCount / Math.max(1, idx.maxIndexLines);
        const nearCap = idx.truncated || ratio >= 0.8;
        budgetText.textContent = idx.lineCount + ' / ' + idx.maxIndexLines + ' 行 · ' + idx.byteSize + ' B';
        budgetText.style.color = nearCap ? 'var(--zm-warn)' : '';
        consolidateBtn.className = nearCap
          ? 'ptmod-zmemory-linkbtn ptmod-zmemory-linkbtn-warn'
          : 'ptmod-zmemory-linkbtn';
      }

      function renderSettingsView() {
        const s = state.settings || {
          enabled: true,
          autoExtract: true,
          injectOnSessionStart: true,
          syncOnCompaction: true,
          llmExtract: { enabled: false, baseUrl: '', model: '', hasApiKey: false },
        };
        const llm = s.llmExtract || { enabled: false, baseUrl: '', model: '', hasApiKey: false };

        function toggleRow(label, key) {
          const cb = el('input', { type: 'checkbox' });
          cb.checked = Boolean(s[key]);
          cb.addEventListener('change', async () => {
            state.settings = await api('/api/settings', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ [key]: cb.checked }),
            });
            render();
          });
          return el('label', { className: 'ptmod-zmemory-toggle' }, [cb, el('span', { textContent: label })]);
        }

        const header = el('div', { className: 'ptmod-zmemory-settings-head' }, [
          el('button', {
            className: 'ptmod-zmemory-linkbtn',
            type: 'button',
            textContent: '← 返回',
            onClick: () => {
              state.settingsOpen = false;
              render();
            },
          }),
          el('h2', { className: 'ptmod-zmemory-settings-title', textContent: 'ZMemory 设置' }),
        ]);

        const basicSec = el('section', { className: 'ptmod-zmemory-section' }, [
          el('div', { className: 'ptmod-zmemory-sec-title', textContent: '基础行为' }),
          toggleRow('启用全局项目记忆', 'enabled'),
          toggleRow('会话结束自动提取 (Stop Hook)', 'autoExtract'),
          toggleRow('新会话启动注入 MEMORY.md 索引 (SessionStart)', 'injectOnSessionStart'),
          toggleRow('上下文压缩后自动同步索引 (Compaction Sync)', 'syncOnCompaction'),
        ]);

        const llmSec = el('section', { className: 'ptmod-zmemory-section' }, [
          el('div', { className: 'ptmod-zmemory-sec-title', textContent: '后台 LLM 提取（ZCode v4 协议，可选）' }),
        ]);

        const llmCb = el('input', { type: 'checkbox' });
        llmCb.checked = Boolean(llm.enabled);
        llmCb.addEventListener('change', async () => {
          state.settings = await api('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ llmExtract: { enabled: llmCb.checked } }),
          });
          render();
        });
        llmSec.appendChild(el('label', { className: 'ptmod-zmemory-toggle' }, [
          llmCb,
          el('span', { textContent: '开启异步 LLM 后台提取（关闭时自动使用本地零配置提取）' }),
        ]));

        if (llm.enabled) {
          const urlIn = el('input', {
            className: 'ptmod-zmemory-input',
            placeholder: 'https://api.openai.com/v1',
            value: llm.baseUrl || '',
          });
          const modelIn = el('input', {
            className: 'ptmod-zmemory-input',
            placeholder: 'gpt-4o-mini / glm-4.5-flash / deepseek-chat',
            value: llm.model || '',
          });
          const keyIn = el('input', {
            className: 'ptmod-zmemory-input',
            type: 'password',
            placeholder: llm.hasApiKey ? 'API Key 已保存（留空保持不变）' : '输入 API Key',
            value: '',
          });
          const msgEl = el('div', { className: 'ptmod-zmemory-meta' });

          const saveLlmBtn = el('button', {
            className: 'ptmod-zmemory-linkbtn ptmod-zmemory-linkbtn-primary',
            type: 'button',
            textContent: '保存配置',
            onClick: async () => {
              state.settings = await api('/api/settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  llmExtract: {
                    enabled: true,
                    baseUrl: urlIn.value.trim(),
                    model: modelIn.value.trim(),
                    ...(keyIn.value.trim() ? { apiKey: keyIn.value.trim() } : {}),
                  },
                }),
              });
              keyIn.value = '';
              msgEl.textContent = '配置已保存（settings.json 0600 权限）';
            },
          });

          const testBtn = el('button', {
            className: 'ptmod-zmemory-linkbtn',
            type: 'button',
            textContent: '测试连接',
            onClick: async () => {
              msgEl.textContent = '正在测试连接…';
              try {
                await api('/api/settings/test-llm', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    baseUrl: urlIn.value.trim(),
                    model: modelIn.value.trim(),
                    ...(keyIn.value.trim() ? { apiKey: keyIn.value.trim() } : {}),
                  }),
                });
                msgEl.textContent = '连接成功 ✓';
              } catch (e) {
                msgEl.textContent = '连接失败: ' + (e.message || String(e));
              }
            },
          });

          llmSec.appendChild(el('div', { className: 'ptmod-zmemory-field' }, [
            el('span', { className: 'ptmod-zmemory-label', textContent: 'Base URL（OpenAI 兼容端点）' }),
            urlIn,
          ]));
          llmSec.appendChild(el('div', { className: 'ptmod-zmemory-field' }, [
            el('span', { className: 'ptmod-zmemory-label', textContent: '模型名称' }),
            modelIn,
          ]));
          llmSec.appendChild(el('div', { className: 'ptmod-zmemory-field' }, [
            el('span', { className: 'ptmod-zmemory-label', textContent: 'API Key（仅存本机，不回传前端）' }),
            keyIn,
          ]));
          llmSec.appendChild(el('div', { className: 'ptmod-zmemory-actions' }, [saveLlmBtn, testBtn]));
          llmSec.appendChild(msgEl);
        }

        const statusChildren = [
          el('div', { className: 'ptmod-zmemory-sec-title', textContent: '状态与本地存储' }),
        ];
        if (s.lastExtract) {
          const le = s.lastExtract;
          const summary = le.ok
            ? '上次后台提取 (' + le.mode + '): 新增/更新 ' + (le.saved || 0) + ' 条，清理 ' + ((le.deleted || 0) + (le.forgotten || 0)) + ' 条'
            : '上次后台提取回退 (' + le.mode + '): ' + (le.error || 'error');
          statusChildren.push(el('div', { className: 'ptmod-zmemory-meta', textContent: summary }));
        }
        statusChildren.push(el('div', {
          className: 'ptmod-zmemory-meta',
          textContent: '本地隔离数据目录: ' + state.dataRoot,
        }));
        const statusSec = el('section', { className: 'ptmod-zmemory-section' }, statusChildren);

        return el('div', { className: 'ptmod-zmemory-settings' }, [header, basicSec, llmSec, statusSec]);
      }

      function render() {
        renderTopbar();
        renderChips();
        renderBody();
        renderFooter();
      }

      projectSelect.addEventListener('change', async () => {
        state.activeSlug = projectSelect.value;
        state.expandedSlug = '';
        state.composerOpen = false;
        state.editingItem = null;
        await loadActiveProjectData();
        render();
      });

      projectToggle.addEventListener('click', async () => {
        const proj = activeProject();
        if (!proj) return;
        await api('/api/projects/' + encodeURIComponent(proj.projectSlug) + '/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !proj.projectEnabled }),
        });
        await refreshAll();
      });

      addBtn.addEventListener('click', () => {
        state.editingItem = null;
        state.errorText = '';
        state.showRaw = false;
        state.settingsOpen = false;
        state.composerOpen = !state.composerOpen;
        render();
      });

      settingsBtn.addEventListener('click', () => {
        state.settingsOpen = !state.settingsOpen;
        if (state.settingsOpen) state.composerOpen = false;
        render();
      });

      let searchTimer = null;
      searchInput.addEventListener('input', () => {
        state.query = searchInput.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(async () => {
          await loadActiveProjectData();
          renderBody();
        }, 120);
      });

      rawBtn.addEventListener('click', () => {
        state.showRaw = !state.showRaw;
        state.composerOpen = false;
        render();
      });

      consolidateBtn.addEventListener('click', async () => {
        if (!state.activeSlug) return;
        await api('/api/projects/' + encodeURIComponent(state.activeSlug) + '/consolidate', { method: 'POST' });
        await refreshAll();
      });

      document.addEventListener('keydown', (e) => {
        const tag = (e.target && e.target.tagName) || '';
        const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
        if (e.key === 'Escape') {
          state.settingsOpen = false;
          state.composerOpen = false;
          state.editingItem = null;
          state.expandedSlug = '';
          render();
          return;
        }
        if (typing) return;
        if (e.key === '/' && !state.showRaw && state.activeSlug) {
          e.preventDefault();
          searchInput.focus();
        } else if (e.key === 'n') {
          e.preventDefault();
          state.editingItem = null;
          state.composerOpen = true;
          state.showRaw = false;
          render();
        }
      });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') refreshAll();
      });

      refreshAll();
    })();
  </script>
</body>
</html>`
}

export async function handleSidecarRequest(req, res, { token = '', preloadJs = '' } = {}) {
  const cleanToken = String(token || '').trim()
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = req.method || 'GET'

    if (!isAllowedLoopbackHost(req.headers.host)) {
      return sendJson(res, 403, { error: 'forbidden host' })
    }

    if (method === 'GET' && path === '/healthz') {
      return sendJson(res, 200, { ok: true, plugin: PLUGIN_ID, version: VERSION })
    }

    if (!isAuthorized(req, url, cleanToken)) {
      return sendJson(res, 401, { error: 'unauthorized' })
    }

    if (method === 'GET' && path === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      return res.end(preloadJs)
    }

    if (method === 'GET' && path === '/') {
      const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      }
      if (tokenEquals(url.searchParams.get('token'), cleanToken)) {
        headers['Set-Cookie'] = `zmemory_token=${encodeURIComponent(cleanToken)}; HttpOnly; SameSite=Strict; Path=/`
      }
      res.writeHead(200, headers)
      return res.end(renderHtml())
    }

    if (method === 'GET' && path === '/api/settings') {
      return sendJson(res, 200, {
        ...sanitizeSettingsForUi(loadSettings()),
        lastExtract: loadLastExtractStatus(),
      })
    }

    if (method === 'POST' && path === '/api/settings') {
      const body = await readJsonBody(req)
      const next = saveSettings(body)
      return sendJson(res, 200, {
        ...sanitizeSettingsForUi(next),
        lastExtract: loadLastExtractStatus(),
      })
    }

    if (method === 'POST' && path === '/api/settings/test-llm') {
      const body = await readJsonBody(req)
      const saved = loadSettings().llmExtract
      const cfg = {
        baseUrl: String(body.baseUrl || saved.baseUrl || '').trim(),
        model: String(body.model || saved.model || '').trim(),
        apiKey: String(body.apiKey || saved.apiKey || '').trim(),
        timeoutMs: saved.timeoutMs,
      }
      const result = await testLlmConnection(cfg)
      return sendJson(res, 200, result)
    }

    if (method === 'GET' && path === '/api/projects') {
      const reg = loadProjectsRegistry()
      const projects = Object.keys(reg).map((slug) => getProjectStats(slug, { isSlug: true }))
      return sendJson(res, 200, { dataRoot: getDataRoot(), projects })
    }

    if (method === 'POST' && path === '/api/memories') {
      const body = await readJsonBody(req)
      const ws = String(body.workspacePath || '').trim()
      const saved = ws
        ? saveMemory(ws, body, { isSlug: false })
        : saveMemory('default-workspace', body, { isSlug: true })
      const reg = loadProjectsRegistry()
      const projectSlug = ws ? Object.keys(reg).find((k) => reg[k]?.workspacePath === ws) || '' : 'default-workspace'
      if (!ws && !reg['default-workspace']) {
        setProjectEnabled('default-workspace', true)
      }
      return sendJson(res, 200, { ...saved, projectSlug })
    }

    const toggleMatch = path.match(/^\/api\/projects\/([^/]+)\/toggle$/)
    if (method === 'POST' && toggleMatch) {
      const slug = decodeURIComponent(toggleMatch[1])
      const body = await readJsonBody(req)
      return sendJson(res, 200, setProjectEnabled(slug, Boolean(body.enabled)))
    }

    const indexMatch = path.match(/^\/api\/projects\/([^/]+)\/index$/)
    if (method === 'GET' && indexMatch) {
      const slug = decodeURIComponent(indexMatch[1])
      return sendJson(res, 200, readIndex(slug, { isSlug: true }))
    }

    const consolidateMatch = path.match(/^\/api\/projects\/([^/]+)\/consolidate$/)
    if (method === 'POST' && consolidateMatch) {
      const slug = decodeURIComponent(consolidateMatch[1])
      return sendJson(res, 200, consolidateProject(slug, { isSlug: true }))
    }

    const memListMatch = path.match(/^\/api\/projects\/([^/]+)\/memories$/)
    if (memListMatch) {
      const slug = decodeURIComponent(memListMatch[1])
      if (method === 'GET') {
        const type = url.searchParams.get('type') || ''
        const q = url.searchParams.get('q') || ''
        const memories = q
          ? searchMemories(slug, { query: q, type, isSlug: true, limit: 100 })
          : listMemories(slug, { isSlug: true, type })
        return sendJson(res, 200, { memories })
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        const saved = saveMemory(slug, body, { isSlug: true })
        return sendJson(res, 200, saved)
      }
    }

    const memItemMatch = path.match(/^\/api\/projects\/([^/]+)\/memories\/([^/]+)$/)
    if (method === 'DELETE' && memItemMatch) {
      const slug = decodeURIComponent(memItemMatch[1])
      const factSlug = decodeURIComponent(memItemMatch[2])
      const forget = url.searchParams.get('forget') === '1'
      return sendJson(res, 200, deleteMemory(slug, factSlug, { isSlug: true, forget }))
    }

    sendJson(res, 404, { error: 'Not found' })
  } catch (err) {
    sendJson(res, 400, { error: err?.message || String(err) })
  }
}

export function createSidecarServer({ token = '', env = process.env } = {}) {
  const cleanToken = String(token || '').trim()
  const preloadJs = findPreloadJs(env)

  return createServer((req, res) => {
    void handleSidecarRequest(req, res, { token: cleanToken, preloadJs })
  })
}

const isEntrypoint =
  Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isEntrypoint) {
  const port = Number(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.SIDECAR_PORT || process.env.PORT || 0,
  )
  const token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || ''
  const server = createSidecarServer({ token })
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address()
    if (addr && typeof addr === 'object') {
      process.stdout.write(`ZMemory sidecar listening on http://127.0.0.1:${addr.port}\n`)
    }
  })

  const shutdown = () => {
    server.close(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
