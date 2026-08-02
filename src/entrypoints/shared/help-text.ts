/**
 * 共享的 `/help` 文本。CLI 和 TUI 复用同一份，避免两边漂移。
 */
import { productVersion } from "../../utils/product.js";

export const HELP_TEXT = `\
AgentLoom v${productVersion} — local coding agent harness.

Slash commands:
  /help                 Show this help
  /exit                 Quit the session (also Ctrl+C twice)
  /clear                Clear conversation history in this session
  /plan [text]          Switch to Plan Mode (read-only); append text to submit a task
  /normal               Switch back to normal permission mode
  /mode <name>          Switch permission mode: default | acceptEdits | plan | bypassPermissions | dontAsk
  /skill list           List available skills
  /skill <name>         Load a skill into the current session
  /skill unload         Unload the active skill

Permission modes:
  default               Ask before every side-effecting action (safe default)
  acceptEdits           Auto-approve file edits; bash/network still prompt
  plan                  Read-only: explore and plan, no writes (exit_plan_mode to submit)
  bypassPermissions     Auto-approve everything (dangerous; never use on untrusted code)
  dontAsk               Non-interactive: any action that would prompt is auto-denied

Tips:
  - The first message in Plan Mode should describe the change you want planned.
  - Shift+Tab cycles permission modes in the TUI.
  - Run \`warpcode doctor\` outside the session to diagnose setup issues.

Docs: https://github.com/rushwola/agent-loom/blob/main/docs/quickstart.md`;
