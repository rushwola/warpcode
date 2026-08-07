# Changelog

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
