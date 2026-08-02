# Changelog

All notable changes to AgentLoom are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to semantic versioning for the npm `@rushwola/agent-loom` package. Pre-1.0 versions may still make breaking changes between minor versions; beta releases (`-beta.x`) are explicitly unsupported snapshots for early testing.

## [Unreleased]

## [0.17.0-beta.0]

This is the first publicly testable release of AgentLoom. Earlier v0.1~v0.16.1 were development iterations building the harness from scratch; this changelog summarizes their cumulative scope rather than listing every individual change.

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
- Auto-memory: AI-proposed, user-confirmed memories written to `.agentloom/memory/`
- Skills system with bundled skills and project-level `.agentloom/skills/<name>/SKILL.md`, progressive disclosure
- Lifecycle hooks (`before/after_user_turn`, `before/after_tool_call`, `before/after_file_write`, `on_error`)
- Read-only subagents for parallel code exploration with isolated context
- Ink-based TUI with streaming output, tool-call display, diff preview, permission prompts
- Plan Mode: read-only exploration with `exit_plan_mode` submitting a plan for approval

### Added in v0.17.0-beta.0

- **`loom doctor`** self-diagnosis command (Node version, env config, shell, directory writability, optional network check; `--json` and `--skip-network` flags)
- **Preflight checks** before interactive startup: fast-fail with actionable hints instead of crashing mid-run
- **First-run welcome banner** (shown once per machine)
- **`/help`** and **`/mode <name>`** slash commands in both TUI and CLI
- **Multi-level `.env` loading**: `<cwd>/.env` overrides `~/.agentloom/.env`, both under real shell env
- **`AgentLoomError.hint`**: user-facing errors now carry a "what to do next" line rendered by CLI/TUI
- **Windows shell support**: new `GitBashShellProvider`, `WslShellProvider`, and experimental `PowerShellProvider`; pure-function path conversion (`C:\...` ↔ `/c/...` ↔ `/mnt/c/...`); `AGENT_LOOM_SHELL` override
- **`AGENT_LOOM_SHELL`** environment variable for forcing a shell provider
- **Shell type injected into system prompt**, so the model generates paths/commands native to the active shell
- **Version exposed** from package.json (`src/version.ts`), used in doctor output and the web_fetch user-agent
- **Cross-platform CI** on GitHub Actions (Ubuntu, macOS, Windows) running typecheck, tests, build, and doctor smoke
- **Documentation**: new README quickstart, plus `docs/quickstart.md`, `docs/configuration.md`, `docs/usage.md`, `docs/security.md`, `docs/faq.md`, `docs/troubleshooting.md`
- **Example project**: `examples/hello-agentloom/` with three guided tasks
- **OSS scaffolding**: CONTRIBUTING.md, CHANGELOG.md, issue/PR templates, CODEOWNERS
- npm package published as **`@rushwola/agent-loom`** with the **`loom`** binary, tagged `beta`

### Changed in v0.17.0-beta.0

- Project renamed from LoopForge to **AgentLoom** (npm name `loopforge` was already taken by an unrelated project)
- All environment variables renamed: `LOOPFORGE_*` → `AGENT_LOOM_*`
- Config directory renamed: `.loopforge/` → `.agentloom/` (project-level) and `~/.loopforge/` → `~/.agentloom/` (global)
- Code identifiers renamed: `LoopForgeError` → `AgentLoomError`, `LoopForgeEnv` → `AgentLoomEnv`, `productName = "AgentLoom"`
- The `ShellProvider` interface gained `toShellPath()` / `toHostPath()` for host↔shell path translation; the existing POSIX provider implements them as identity
- Several high-frequency errors (missing env vars, unsupported provider, shell not found, web search misconfig) now include a `hint` field

### Migration from v0.16.1 or earlier

If you ran a pre-v0.17 build locally:

```bash
# 1. Update environment variable names in your .env
#    LOOPFORGE_API_KEY  → AGENT_LOOM_API_KEY  (etc.)

# 2. Rename project config directory to keep history/sessions
mv .loopforge .agentloom
mv ~/.loopforge ~/.agentloom   # if you had a global one
```

Sessions, memories, and skills are not otherwise changed; the directory rename is all that's needed.

### Known issues

- PowerShell support is experimental; bash-style command syntax (`&&`, `grep`, etc.) may not work
- No OS-level sandbox yet (planned for v1.1); don't run `bypassPermissions` mode against untrusted code
- Only the OpenAI-compatible provider is implemented (additional providers planned for v1.2)
