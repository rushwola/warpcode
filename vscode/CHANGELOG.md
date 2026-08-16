# Changelog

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
