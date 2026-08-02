# Warpcode

A from-scratch local coding agent that lives in your VSCode sidebar. Chat with your codebase, let it read/edit files, run commands, and review diffs before they're applied.

Warpcode is built without frameworks like LangChain or Copilot — just a hand-written agent loop, OpenAI-compatible LLM API, and explicit permission prompts.

## Features

- 💬 Chat with your project via an OpenAI-compatible LLM (OpenAI, DeepSeek, Ollama, vLLM, etc.)
- 📁 Reads, edits, and writes files with inline diffs and Approve/Deny
- 🖥️ Runs bash commands in a dedicated VSCode terminal with real-time output
- 🔍 Glob/grep/search built in
- 📝 Todo list, plan mode, skills, and memory
- 🔑 API keys stored in VSCode's encrypted SecretStorage

## Setup

1. Install the extension
2. Open the Warpcode sidebar (activity bar icon)
3. On first run, enter your model name, base URL, and API key
4. Start chatting

## Commands

- **Warpcode: Open Chat** — focus the sidebar
- **Warpcode: Reload Session** — restart the current session

## Keyboard

- **Enter** — send message
- **Shift+Enter** — newline
- `/clear` — clear chat history
- `/mode <name>` — switch permission mode (default, acceptEdits, bypass, plan, dontAsk)

## Why a VSCode extension?

The CLI/TUI build of Warpcode has a known issue with macOS Terminal.app + Chinese input methods (IME) that crashes Terminal. The VSCode extension sidesteps this entirely because input is handled by Chromium, so Wubi/Pinyin/etc. work perfectly.

## Privacy

- Your API key is stored in VSCode SecretStorage (encrypted at rest)
- Code is sent only to the LLM endpoint you configure
- No telemetry

## License

MIT
