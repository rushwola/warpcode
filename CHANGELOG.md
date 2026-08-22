# Changelog

All notable changes to Warpcode are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to semantic versioning for the npm `warpcode` package. Pre-1.0 versions may still make breaking changes between minor versions; beta releases (`-beta.x`) are explicitly unsupported snapshots for early testing.

## [1.2.2] — 2026-08-22

### Reference 跨项目（实验性）

**Added**
- `references` 配置段（`local` 路径 / `git` URL 四种格式），`features.references` 开关（默认 `false` 实验性）
- `ReferenceService` 长生命周期内核：物化（git clone --depth 1 / fetch + reset）、5 分钟定时 refresh、失败退避（连失 3 次封顶 1 小时）、单 reference 失败不阻塞整体
- `ReferenceNavigationService` facade（与 ProjectNavigationService 同形态），经 runtime barrel 暴露给入口层
- `@<ref>/<path>` 路径语法（reference 路径**必填**前缀，不 fallback workspace）；workspace.resolvePath 内部判 `@` 前缀分流
- FileIndex 多根：`addPaths` / `removePathsWhere` 增量方法；find_file 跨 reference 根搜，结果带 `@<ref>/` 前缀
- LSP multi-root：LspManagerOptions.extraRoots + addRoot/removeRoot；LspClient.initialize 传完整 workspaceFolders 数组
- PermissionGate `external_directory` 硬 deny：reference 路径写 → deny；任何 PermissionMode（包括 bypassPermissions）都不能放行；双保险（bash-risk 升级 dangerous + 工具层 prepare 检查）
- bash-risk 加 reference-aware 检查（写 reference → dangerous）
- 项目导航与 reference 共用 mtime/frecency；reference 路径不 boost frecency（兑现 v1.2.1 stage §6.2 伏笔）
- `<available_references>` system prompt 段（priority=70，介于 overview=60 与 skills=90 之间）
- VSCode 设置页 ReferenceSection 组件（嵌在 FeaturesTab 底部）：Add / Remove / Refresh all 操作 + 状态徽标（ready / loading / error / behind N commits）
- postMessage 协议：`references_list` / `references_add` / `references_remove` / `references_refresh`
- runtime 事件 `referencesChanged` 桥接 ReferenceTab 自动刷新
- `WARPCODE_DISABLE_REFERENCES=1` 环境变量兜底
- 文档：[docs/usage/references.md](docs/usage/references.md)（使用场景、权限模型、安全说明）、[docs/configuration.md](docs/configuration.md) references 段

**Fixed**
- `Workspace.setReferenceRoots` 接收的 Map 方向修正（之前 `getAbsDirIndex()` 被错传，正确形状应是 `name → absDir`，否则 `@<ref>/` 路径解析会 "unknown reference"）
- `isSameConfig` 补全 `description` / `hidden` 字段比较——手改这两个字段后 Refresh 现在能立即生效
- `ReferenceRow` 的 prop 名 `ref` 改为 `item`——`ref` 是 Preact DOM ref 保留名，导致组件内 `ref` 是 undefined
- 设置页 `references_*` 消息路由修正：reference 管理不依赖 runtime 启动，直接走扩展级常驻 service

**Notes**
- reference 缓存保留：关 `features.references` 不清理 `~/.warpcode/repos/`，重开免 clone
- `hidden` 字段预留，本期不参与过滤（与 opencode 对齐）
- CLI/TUI 启动横幅显示已挂载 reference（带 description 的）；CLI 子命令（`warpcode references list/add/...`）不在 v1.2.2 范围

## [0.17.0-beta.0]

This is the first publicly testable release of Warpcode. Earlier v0.1~v0.16.1 were development iterations building the harness from scratch; this changelog summarizes their cumulative scope rather than listing every individual change.

### Added — harness capabilities (cumulative v0.1~v0.16.1)

- Agent loop with streaming model responses and manual tool-use cycle
- Tools: `read_file`, `list_files`, `glob`, `grep`, `edit_file`, `write_file`, `bash`, `web_search`, `web_fetch`, `update_todo`, `write_memory`, `skill`, `run_subagent`, `enter_plan_mode`, `exit_plan_mode`
- Permission system with five modes (`default`, `acceptEdits`, `plan`, `bypassPermissions`, `dontAsk`), per-command risk classification, and hard-deny for dangerous operations
- Bash execution via a `ShellProvider` abstraction with env-var whitelist, secret redaction, timeout, output truncation, and process-tree termination
- Optional web retrieval (Tavily) with `web_fetch` treating external content as untrusted data
- Session persistence (JSONL logs + per-session metadata), `session list` / `resume` / `replay`
- Context manager: token estimation, API-round grouping, early-history trimming, tool-result compression
- Structured todo state with per-turn injection and resume recovery
- Project instructions (`AGENTS.md` discovery, parent-directory cascade, global fallback)
- Auto-memory: AI-proposed, user-confirmed memories written to `.warpcode/memory/`
- Skills system with bundled skills and project-level `.warpcode/skills/<name>/SKILL.md`, progressive disclosure
- Lifecycle hooks (`before/after_user_turn`, `before/after_tool_call`, `before/after_file_write`, `on_error`)
- Read-only subagents for parallel code exploration with isolated context
- Ink-based TUI with streaming output, tool-call display, diff preview, permission prompts
- Plan Mode: read-only exploration with `exit_plan_mode` submitting a plan for approval

### Added in v0.17.0-beta.0

- **`warpcode doctor`** self-diagnosis command (Node version, env config, shell, directory writability, optional network check; `--json` and `--skip-network` flags)
- **Preflight checks** before interactive startup: fast-fail with actionable hints instead of crashing mid-run
- **First-run welcome banner** (shown once per machine)
- **`/help`** and **`/mode <name>`** slash commands in both TUI and CLI
- **Multi-level `.env` loading**: `<cwd>/.env` overrides `~/.warpcode/.env`, both under real shell env
- **`WarpcodeError.hint`**: user-facing errors now carry a "what to do next" line rendered by CLI/TUI
- **Windows shell support**: new `GitBashShellProvider`, `WslShellProvider`, and experimental `PowerShellProvider`; pure-function path conversion (`C:\...` ↔ `/c/...` ↔ `/mnt/c/...`); `WARPCODE_SHELL` override
- **`WARPCODE_SHELL`** environment variable for forcing a shell provider
- **Shell type injected into system prompt**, so the model generates paths/commands native to the active shell
- **Version exposed** from package.json (`src/version.ts`), used in doctor output and the web_fetch user-agent
- **Cross-platform CI** on GitHub Actions (Ubuntu, macOS, Windows) running typecheck, tests, build, and doctor smoke
- **Documentation**: new README quickstart, plus `docs/quickstart.md`, `docs/configuration.md`, `docs/usage.md`, `docs/security.md`, `docs/faq.md`, `docs/troubleshooting.md`
- **Example project**: `examples/hello-warpcode/` with three guided tasks
- **OSS scaffolding**: CONTRIBUTING.md, CHANGELOG.md, issue/PR templates, CODEOWNERS
- npm package published as **`warpcode`** with the **`warpcode`** binary, tagged `beta`

### Changed in v0.17.0-beta.0

- Project renamed from LoopForge to **Warpcode** (npm name `loopforge` was already taken by an unrelated project)
- All environment variables renamed: `LOOPFORGE_*` → `WARPCODE_*`
- Config directory renamed: `.loopforge/` → `.warpcode/` (project-level) and `~/.loopforge/` → `~/.warpcode/` (global)
- Code identifiers renamed: `LoopForgeError` → `WarpcodeError`, `LoopForgeEnv` → `WarpcodeEnv`, `productName = "Warpcode"`
- The `ShellProvider` interface gained `toShellPath()` / `toHostPath()` for host↔shell path translation; the existing POSIX provider implements them as identity
- Several high-frequency errors (missing env vars, unsupported provider, shell not found, web search misconfig) now include a `hint` field

### Migration from v0.16.1 or earlier

If you ran a pre-v0.17 build locally:

```bash
# 1. Update environment variable names in your .env
#    LOOPFORGE_API_KEY  → WARPCODE_API_KEY  (etc.)

# 2. Rename project config directory to keep history/sessions
mv .loopforge .warpcode
mv ~/.loopforge ~/.warpcode   # if you had a global one
```

Sessions, memories, and skills are not otherwise changed; the directory rename is all that's needed.

### Known issues

- PowerShell support is experimental; bash-style command syntax (`&&`, `grep`, etc.) may not work
- No OS-level sandbox yet (planned for v1.1); don't run `bypassPermissions` mode against untrusted code
- Only the OpenAI-compatible provider is implemented (additional providers planned for v1.2)
