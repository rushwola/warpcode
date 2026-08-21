# Changelog

## 1.2.1

- **grep is now ripgrep-fast, with ranked results**: grep runs on ripgrep (system `rg` first, then a cross-platform `rg` binary bundled inside the extension via `@vscode/ripgrep`, falling back to the previous pure-JS streaming scanner if neither is available). Results are ranked by a weighted blend of **modification time, match density, file type and frecency** — recently edited/visited `.ts` files surface to the top instead of hundreds of unordered lines, and truncated results say so explicitly.
- **Agent knows what you're looking at**: your active editor and recently opened files are now injected into every turn (`<workspace_activity>`), so the agent can start from where you are instead of asking. A compact **📄 indicator above the input** shows the current file (toggleable from Settings → General); it's a VSCode-only capability — CLI/TUI degrade gracefully without it.
- **Frecency learns from everything**: `read_file` / `edit_file` / `write_file` / `grep` hits all boost a file's frecency (grep boosts are scaled and capped), so "recently touched" files rank higher across `find_file` and grep results.
- **`@`-mention file completion**: type `@` in the chat input to fuzzy-search the project file index inline — navigate with ↑/↓, confirm with Enter/Tab or a click. IME composition and mid-word `@` (emails) never trigger it.
- **Richer project overview**: `project_overview` now returns structured recent commits (hash/subject/date) and language ratios with percentages, while the compact system-prompt section stays small and cache-friendly.

## 1.2.0

- **`find_file` — fuzzy filename search**: fzf-style matching (character bitmap prefilter, boundary/camelCase/consecutive/first-char bonuses, smart case, test-path penalty) over a pure in-memory file index, ranked by **frecency** (3-day half-life decay — reading or picking a file boosts it) and modification time. Built from `git ls-files` (tracked + untracked) with a `walkFiles` fallback for non-git workspaces; the index rebuilds incrementally (progressive chunks) and only when a sampled signature changes, so it stays fresh without file watchers.
- **`project_overview` — the map before the code**: a compact snapshot of the workspace (project type, languages, frameworks, entrypoints, top-level layout, git branch / recent commits / dirty count, scale) is injected into the **first turn's system prompt** (`<project_overview>` section) so the agent starts oriented instead of poking around. A `project_overview` tool returns the full detail on demand; the section refreshes when the fingerprint changes.
- **Proactive diagnostics**: a new `lsp_diagnostics` tool queries errors across the workspace (files the server has already analyzed) or forces analysis of one file, with severity filtering; a per-turn `<workspace_diagnostics>` section surfaces current workspace errors automatically (LRU-deduplicated, throttled, and invalidated on edit so fixes disappear immediately).
- **LSP upgrades**: `lsp typeDefinition` jumps to a type's declaration; `workspaceSymbol` now supports an empty query (lists everything — falls back to aggregating `documentSymbol` over opened files, since tsserver returns nothing for an empty workspace query), `kind` filtering (class/interface/function/…), `filePath` filtering and a `limit` (default 50, cap 200); `ContentModified` (-32801) requests auto-retry with backoff instead of silently returning nothing.
- **Fix: grep no longer misses large files**: files beyond the read cap are now scanned with a streaming reader (no false "No matches found" past ~200KB); oversized single-line matches are clipped around the hit with an ellipsis instead of flooding the result.
- **Feature toggles hot-reload**: the three new capabilities (file index, project overview, workspace diagnostics) are individually toggleable from Settings → Features and apply immediately without reloading the extension or rebuilding the LSP server; disabling any of them leaves the core agent loop untouched.

## 1.1.0

- **Language Server Protocol (LSP) integration**: a single `lsp` tool gives the agent semantic code understanding — hover (types/docs), go-to-definition, find references, implementations, incoming/outgoing call hierarchy, document symbols, and workspace-wide symbol search. Multiple language servers run concurrently; their results are merged. This is the biggest capability addition since 1.0: the agent no longer has to rely on `grep` alone to understand code structure.
- **Post-edit diagnostics (automatic)**: after every file edit, Warpcode feeds the new content to the relevant language server(s), waits for diagnostics to settle, and injects any errors/warnings as a `<diagnostics>` block on the next turn — forming a sub-second "edit → see error → fix" verify loop without running a full build.
- **25+ built-in servers** via a curated catalog: TypeScript, ESLint, Biome, Oxlint, Go (gopls), Python (Pyright), Rust (rust-analyzer), C/C++, Zig, Lua, Ruby, Elixir, Swift, Bash, YAML, JSON, CSS, Vue, Svelte, Astro, Prisma, Terraform, Dockerfile, PHP, Dart. Each server starts lazily on first use; Node-based servers fall back to an isolated `npx` copy when no local binary is found. Add custom stdio servers from the settings UI.
- **LSP panel**: a new **LSP** tab in settings shows all servers (built-in and custom) with live status (idle / ready / error), responsible file extensions, install hints, and error details. Toggle servers individually or turn LSP off entirely; changes hot-reload without dropping connections for unaffected servers.
- **Settings page redesign**: the chat header now has a single ⚙️ Settings button. Inside, a left-nav with 7 tabs — **General, Providers, Credentials, MCP, LSP, Features, Config file** — replaces the old top-tab layout. The new **General** tab exposes chat font size, input font size, message width, timestamps, and compact mode (previously only editable via JSON).
- **Scope badges throughout settings**: each provider/model/server now shows where it was defined (`builtin`, `user override`, `project override`) so you can tell which config layer a value comes from in the merged view.
- **Fix: per-server LSP toggle no longer kills all servers**: disabling one language server now only stops that server's process; other running servers stay connected.
- **Fix: `workspaceSymbol` reliability on TypeScript projects**: first-call empty results are now handled with automatic warmup (opening representative files), a semantic "kick" to trigger tsserver's lazy project loading, and polling. Test files (`.test.ts`/`.spec.ts`) are excluded from warmup to avoid a tsserver quirk where opening an `exclude`d file causes workspace symbols to return zero results permanently for that session.
- **Fix: LSP status badges** now have readable text in both light and dark themes, and install commands (which can be long) have a one-click **Copy** button.

## 1.0.0

- **MCP is now a resident, extension-level capability**: trusted MCP servers connect at VSCode activation — **without** starting an AgentRuntime or creating an empty session. Connections outlive runtime/config changes; only sending a chat message boots a runtime. The MCP panel shows **real live status** (connecting / connected / needs-auth / failed / disabled), and all management (connect, disconnect, enable, disable, trust/deny, refresh) plus OAuth work without a runtime.
- **MCP panel**: manage servers from the sidebar — connect/disconnect, enable/disable, trust prompts, retry failed connections, and inspect each server's tool list. A new **🔌** button in the chat header opens it.
- **OAuth 2.1 (PKCE) for MCP**: HTTP servers that require authorization (e.g. Linear) trigger a browser-based PKCE flow; tokens are stored in `~/.warpcode/auth.json` (0600) and reused across sessions. Supports RFC 9728 `WWW-Authenticate` resource metadata discovery and a local loopback callback.
- **MCP tools via deferred loading**: connected MCP tools aren't all dumped into the model's tool list (which would waste tokens). A resident `tool_search` tool lets the model find and load tools by keyword or exact name; `mcp_list_resources` / `mcp_read_resource` expose MCP resources (text inline, binary saved under `.warpcode/tmp/mcp/`). The full schema only reaches the model after it searches for a tool.
- **MCP config**: declare servers in `warpcode.jsonc` under `mcp.servers` (stdio or Streamable HTTP), or via a standard `.mcp.json`. Config changes to the `mcp` section hot-reload without dropping connections or rebuilding the runtime. Env interpolation uses `${env:VAR}` (the old `{env:VAR}` still works).
- **Markdown rendering upgraded**: assistant messages now render GFM tables, strikethrough, nested lists, task lists, `__bold__`/`_italic_`, and syntax-highlighted code (mapped to VSCode dark/light themes). Output is sanitized with DOMPurify before rendering — model output is untrusted, so `<script>`, event handlers, `javascript:` URLs and iframes are stripped; external links open in a new tab safely.
- Elicitation support: MCP servers that request additional input during a tool call show a form in the chat.
- Chat header buttons now show an instant hover tooltip.

## 0.21.0

- **Structured config (v0.21)**: the flat `.env` setup is replaced by a clean three-layer system. Project/global `warpcode.jsonc` (JSONC, committable, comments allowed, **no secrets**) holds providers, model selection, agent bindings, permissions, features and runtime; API keys move to a separate `~/.warpcode/auth.json` (0600, never committed); `.env` is demoted to a secret fallback and per-environment override channel.
- **Multi-provider × multi-model**: declare any number of OpenAI-compatible providers and bind different models to the main agent and subagents using `provider/model` references. A built-in provider catalog ships defaults for OpenAI, OpenRouter, DeepSeek, Groq and Ollama.
- **Per-session model switching**: a 🧠 model dropdown now sits next to the permission selector at the bottom of the chat. Pick a model any time — it takes effect on the next turn without restarting. The ★ **Set as default** action persists the choice to the project config; plain selections stay session-only. Switching before the first message no longer eagerly boots a runtime, opens a terminal, or creates an empty session.
- **Settings page redesign**: split into a **Credentials** tab (add/remove API keys, writing only to `auth.json`) and a **Project config** tab (simple field form plus an Advanced JSONC editor with live validation and field-level, comment-preserving saves). Unknown fields and bad values are rejected with exact JSON-path errors.
- **Model limits now actually apply**: `model.limit.context` (per-model context window) is honored again, and `model.limit.output` now drives both the context-trimming output reserve and the API `max_tokens`.
- The kernel no longer reads `WARPCODE_DISABLE_*` / shell / context-window env vars directly; everything routes through the structured config. Old `WARPCODE_API_KEY` (no provider id) and `.warpcode/config.json` are no longer read — set keys per provider instead.

## 0.20.0

- **Skill Packages (v0.20)**: skills grow beyond a single `SKILL.md`. A skill can now bundle `references/`, `templates/`, `examples/`, and `scripts/` resources alongside it. At startup Warpcode builds a lightweight manifest (resource names and sizes) without loading full contents; when a skill activates the model sees the full list of available resources with their workspace-relative paths and reads only what it needs via `read_file`. Per-package size and file-count limits keep the index bounded, and symlinks are rejected during discovery.

## 0.19.0

- **Turn lifecycle & interruption (v0.19)**: a proper turn state machine (idle / running / waiting_permission / aborting / error) with a `TurnController`. The runtime is now the single source of truth for status; the UI only subscribes instead of inferring state.
- **Stop anywhere, safely**: the Stop button (and now the **Esc** key) aborts the in-flight model stream, running bash commands, web fetches, and subagents via a single `AbortSignal` threaded through the whole stack.
- **Interrupt-and-resend**: sending a message while the agent is running now atomically cancels the current turn and starts the new one ("stop and listen to me").
- **Transcript repair on abort**: interrupted turns are repaired so the conversation history always stays API-valid — partial assistant text is preserved, unfinished tool calls get synthetic cancelled results, and no orphaned tool uses remain. Resuming/replaying after an abort works correctly.
- **Todo panel**: task status (the model's `update_todo` calls) now renders as a dedicated panel above the input box with live progress, instead of only being visible inside a tool card.
- **Session name appears instantly**: a new chat is auto-named from your first message, and the chat header updates immediately instead of only showing in the history list.
- Fix: a 400 ("content or tool_calls must be set") that could occur when stopping immediately after sending a message, before the first model token arrived.

## 0.18.0

- Initial VSCode extension release
- Chat sidebar with streaming Markdown responses
- File read/edit/write tools with diff review and Approve/Deny
- Bash tool runs in a dedicated VSCode PseudoTerminal
- Glob, grep, and list-files tools
- Todo list and plan mode support
- API keys stored in SecretStorage
- Chinese/Japanese IME works correctly (Chromium handles input)
