# ZMemory for Antigravity (`agy-powertools-mods-zmemory`)

[中文](#中文) | [English](#english)

---

## 中文

将 [ZCode](https://github.com/zai-org/ZCode) 的**细粒度本地 Markdown 项目记忆原型**引入 Antigravity 2.0：纯本地存储、零外部依赖、与 Antigravity 内置记忆和平共存，**可完全脱离 `agy-powertools` 独立运行**，同时也 100% 兼容 [Agy Powertools 伴生插件规范](https://github.com/WhiteBr1ck/agy-powertools/blob/main/docs/COMPANION_PLUGINS.md)。

### 1. 最简安装（30 秒）

环境要求：Node.js >= 20。

**macOS / Linux：**
```bash
git clone https://github.com/Echo-Smith/Agy-zmemory.git
cd Agy-zmemory && chmod +x install.sh uninstall.sh && ./install.sh
```

**Windows (PowerShell)：**
```powershell
git clone https://github.com/Echo-Smith/Agy-zmemory.git
cd Agy-zmemory; .\install.ps1
```

安装完成后，打开 Antigravity 左侧栏 **Plugins**，启用 **ZMemory for Antigravity** 即可（如未立刻刷新列表，重启一次桌面端）。

### 2. 最简使用

- **直接对话**：在任意项目中对 Agent 说“记住：这个项目统一使用 pnpm”，会话结束后自动沉淀；说“忘掉 pnpm”时，Agent 会先列出匹配候选条目请你确认，再精准永久遗忘（防止误删）。
- **侧栏可视化管理**：打开右侧 **ZMemory** 面板——单行列表即 `MEMORY.md` 索引，点击展开查看/编辑/删除/永久遗忘，点 `+` 手动添加，点 `MEMORY.md` 看原文，点 `整理` 去重重建索引。
- **按需开启后台 LLM 提取（可选）**：点面板右上角 `⚙`，开启 **后台 LLM 提取 (ZCode v4)** 并填写任意 OpenAI 兼容端点，即可在每轮对话后异步提炼隐式架构约束并清理过时记忆（未配置时默认使用零配置本地提取）。

### 3. 核心功能

| 能力 | 说明 |
| :--- | :--- |
| **两层纯 Markdown 存储** | `MEMORY.md` 单行索引（200 行 / 25KB 启动预算门控）+ 原子 `*.md` 事实文件，不进 Git 仓库 |
| **四类结构化记忆** | `偏好 (user)` · `反馈 (feedback)` · `项目 (project)` · `参考 (reference)`，按工作区路径强隔离 |
| **增量渲染与压缩同步** | `SessionStart` 首次注入；`PreInvocation` 仅在索引变化或上下文 Compaction 压缩后重新同步，零冗余 Token |
| **防泄密与永久遗忘** | 内置 API Key / Token / 私钥写入拦截；`zmemory_forget` 记录 SHA-256 墓碑防止自动提取复生 |
| **与内置记忆零冲突** | 8 个 MCP 工具统一 `zmemory_*` 前缀；注入块明确标注为背景参考，绝不覆盖内置 Knowledge Items 或 Rules |

### 4. 安全与运行时范围披露

- **本地写入范围**：仅限 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-zmemory/`（`settings.json` 权限 `0600`、`projects.json`、各项目 `memory/*.md`、`MEMORY.md`、`tombstones.json`、临时任务与提取状态）以及当前对话的 `artifactDirectoryPath/scratch/.zmemory_hook_state.json`。
- **本地只读范围**：仅在 `Stop` Hook 增量读取当前会话的 `transcriptPath`。
- **注册扩展点**：MCP Server（`zmemory`）、Lifecycle Hooks（`SessionStart` / `PreInvocation` / `Stop`，全部 fail-open）、`127.0.0.1` 令牌鉴权 Sidecar UI（零 `innerHTML` / `eval`）、Rules 与 Skill。
- **外部网络请求**：默认**零外部网络请求、零遥测**；仅当用户主动开启并配置「后台 LLM 提取」时，才请求用户填写的 Base URL。
- **绝不触碰**：不修改 `app.asar`、不读写 `agy-powertools/`、不触碰 `~/.gemini/config/config.json` 或任何系统钥匙串凭据。

### 5. 卸载

```bash
# macOS / Linux
./uninstall.sh             # 卸载插件，保留本地记忆数据
./uninstall.sh --purge-data  # 彻底删除插件与本地记忆数据
```

```powershell
# Windows (PowerShell)
.\uninstall.ps1
.\uninstall.ps1 -PurgeData
```

---

## English

Bring [ZCode](https://github.com/zai-org/ZCode)'s **fine-grained local Markdown project memory prototype** to Antigravity 2.0. Pure local files, zero npm dependencies, peaceful coexistence with Antigravity built-in memory — **works completely standalone without `agy-powertools`**, while remaining 100% compliant with the [Agy Powertools Companion Plugin Guide](https://github.com/WhiteBr1ck/agy-powertools/blob/main/docs/COMPANION_PLUGINS.md).

### 1. Quick Install (30 seconds)

Requirement: Node.js >= 20.

**macOS / Linux:**
```bash
git clone https://github.com/Echo-Smith/Agy-zmemory.git
cd Agy-zmemory && chmod +x install.sh uninstall.sh && ./install.sh
```

**Windows (PowerShell):**
```powershell
git clone https://github.com/Echo-Smith/Agy-zmemory.git
cd Agy-zmemory; .\install.ps1
```

Then open Antigravity **Plugins** in the left sidebar and enable **ZMemory for Antigravity** (restart the desktop app once if the newly installed plugin does not appear immediately).

### 2. Quick Usage

- **Just chat**: Tell the agent *"Remember: this repo uses pnpm"* to persist automatically after the turn; when you ask to forget a memory, the agent lists matching candidates for confirmation before calling `zmemory_forget` (preventing accidental deletion).
- **Minimalist Sidecar UI**: Open the **ZMemory** auxiliary pane — each 1-line row mirrors `MEMORY.md`; click a row to expand/edit/delete/forget, click `+` to add, `MEMORY.md` to view raw index, or `Consolidate` to deduplicate and rebuild.
- **Optional Async LLM Extraction**: Click `⚙` in the top-right corner, enable **Background LLM Extraction (ZCode v4)**, and enter any OpenAI-compatible endpoint to extract implicit architectural decisions and prune stale facts asynchronously without blocking turns (zero-config local heuristic extraction is used by default).

### 3. Key Features

| Feature | Details |
| :--- | :--- |
| **Two-Layer Local Markdown** | `MEMORY.md` single-line index (200-line / 25KB startup cap) + atomic `*.md` fact files, never committed to Git |
| **4 Structured Memory Types** | `user` · `feedback` · `project` · `reference`, strictly isolated per workspace path |
| **Delta & Compaction Sync** | Injects once on `SessionStart`; `PreInvocation` re-injects only on index hash delta or after context compaction |
| **Secret Guard & Tombstones** | Blocks API keys/tokens/private keys from being saved; `zmemory_forget` records SHA-256 tombstones to prevent re-extraction |
| **Zero Conflict with Built-in Memory** | 8 `zmemory_*` prefixed MCP tools; injected index is explicitly marked background-only and never overrides Knowledge Items or Rules |

### 4. Security & Runtime Scope Disclosure

- **Local Writes**: Strictly limited to `~/.gemini/antigravity/plugin_data/agy-powertools-mods-zmemory/` (`settings.json` mode `0600`, `projects.json`, per-project `memory/*.md`, `MEMORY.md`, `tombstones.json`, temp jobs/status) and `artifactDirectoryPath/scratch/.zmemory_hook_state.json`.
- **Local Reads**: Incrementally reads the active session `transcriptPath` in the `Stop` hook only.
- **Registered Extension Points**: MCP Server (`zmemory`), Lifecycle Hooks (`SessionStart` / `PreInvocation` / `Stop`, fail-open), `127.0.0.1` token-authenticated Sidecar UI (zero `innerHTML` / `eval`), Rules, and Skill.
- **Outbound Network**: **Zero outbound requests and zero telemetry by default**; network calls occur only when the user explicitly enables and configures an OpenAI-compatible LLM endpoint.
- **Never Touches**: Never modifies `app.asar`, `agy-powertools/`, `~/.gemini/config/config.json`, or OS keyrings/OAuth credentials.

### 5. Uninstall

```bash
# macOS / Linux
./uninstall.sh             # Remove plugin, keep local memory data
./uninstall.sh --purge-data  # Remove plugin and delete all local memory data
```

```powershell
# Windows (PowerShell)
.\uninstall.ps1
.\uninstall.ps1 -PurgeData
```

## Development & Tests

```bash
npm run check
npm test
```

## License

[MIT](LICENSE)
