/**
 * Main chat UI: header bar + messages list + input box + permission prompt overlay.
 */

import { h, Fragment } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { PermissionPrompt, PermissionMode } from "../../../../runtime/types.js";
// components/ → webview/ → vscode/ → entrypoints/ → src/ → runtime/types
import type { TimelineItem, ToolItem } from "./types.js";
import { ToolCard } from "./ToolCard.js";
import { WelcomeMessage } from "./WelcomeMessage.js";
import { renderMarkdown } from "../lib/markdown.js";
import { formatClockTime } from "../lib/time.js";

import { vscode as getApi } from "../lib/vscode.js";
const api = getApi();

type Props = {
  items: TimelineItem[];
  status: string;
  error: string | null;
  permission: { requestId: string; prompt: PermissionPrompt } | null;
  mode: PermissionMode | null;
  version: string;
  sessionName: string | null;
  onSend: (text: string) => void;
  onRespondPermission: (approved: boolean) => void;
  onChangeMode: (mode: PermissionMode) => void;
  onClear: () => void;
  onOpenSettings: () => void;
  onOpenHistory: () => void;
  onNewSession: () => void;
};

export function Chat(props: Props) {
  const {
    items, status, error, permission, mode, version, sessionName,
    onSend, onRespondPermission, onChangeMode, onClear, onOpenSettings,
    onOpenHistory, onNewSession,
  } = props;
  const [input, setInput] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items]);

  const submit = useCallback(() => {
    if (permission) return;
    const text = input.trim();
    if (!text) return;
    onSend(text);
    setInput("");
  }, [input, onSend, permission]);

  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      // Slash commands: /clear, /mode <name>, /help
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        const trimmed = input.trim();
        if (trimmed.startsWith("/")) {
          const [cmd, ...rest] = trimmed.slice(1).split(/\s+/);
          switch (cmd) {
            case "clear":
              onClear();
              setInput("");
              return;
            case "mode":
              if (rest[0]) {
                onChangeMode(rest[0] as PermissionMode);
              }
              setInput("");
              return;
            case "help":
              window.open("https://github.com/rushwola/agent-loom", "_blank");
              setInput("");
              return;
            default:
              // fall through to send as text
              break;
          }
        }
        submit();
      }
    },
    [submit, onClear, onChangeMode],
  );

  return h(Fragment, null, [
    // 标题栏：左侧会话名（fallback "New chat"），右侧 New + History + Settings
    h("div", { key: "header", class: "chat-header" }, [
      h("div", {
        key: "title",
        style: "font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:50%",
        title: sessionName || "New chat",
      }, sessionName || "New chat"),
      h("div", { key: "actions", style: "display:flex;gap:4px;align-items:center" }, [
        h("button", {
          key: "new",
          class: "secondary icon-btn",
          onClick: onNewSession,
          title: "New chat",
        }, "+ New"),
        h("button", {
          key: "history",
          class: "secondary icon-btn",
          onClick: onOpenHistory,
          title: "History",
        }, "📜"),
        h("button", {
          key: "settings",
          class: "secondary icon-btn",
          onClick: onOpenSettings,
          title: "Settings",
        }, "⚙️"),
      ]),
    ]),
    h("div", { key: "msgs", ref: listRef, id: "messages" }, [
      items.length === 0
        ? h(WelcomeMessage, { key: "welcome", version, onOpenSettings })
        : items.map((item) => renderTimelineItem(item)),
    ]),
    error ? h("div", { key: "err", class: "error-banner" }, `⚠️ ${error}`) : null,
    permission
      ? h(PermissionBox, {
          key: "perm",
          prompt: permission.prompt,
          onApprove: () => onRespondPermission(true),
          onDeny: () => onRespondPermission(false),
        })
      : null,
    h("div", { key: "input-area" }, [
      h("div", { key: "status", class: "status", style: "display:flex;justify-content:space-between;align-items:center" }, [
        h("span", null, statusLabel(status)),
        mode
          ? h("span", { style: "opacity:0.7" }, [
              "Mode: ",
              h("select", {
                  value: mode,
                  onChange: (e: Event) => onChangeMode((e.target as HTMLSelectElement).value as PermissionMode),
                  style: "background:var(--input-bg);color:var(--input-fg);border:1px solid var(--input-border);font-size:11px;padding:1px 4px",
                },
                h("option", { value: "default" }, "default"),
                h("option", { value: "acceptEdits" }, "acceptEdits"),
                h("option", { value: "bypassPermissions" }, "bypass"),
                h("option", { value: "dontAsk" }, "dontAsk"),
                h("option", { value: "plan" }, "plan"),
              ),
            ])
          : null,
      ]),
      h("textarea", {
        key: "ta",
        value: input,
        placeholder: permission
          ? "Waiting for your approval..."
          : "Ask anything... (Enter to send, Shift+Enter for newline, / for commands)",
        onInput: (e: Event) => setInput((e.target as HTMLTextAreaElement).value),
        onKeyDown,
        disabled: !!permission,
        rows: 3,
      }),
    ]),
  ]);
}

function statusLabel(status: string): string {
  switch (status) {
    case "thinking": return "● Thinking...";
    case "tooling": return "● Running tool...";
    case "waiting_permission": return "● Waiting for approval";
    case "error": return "● Error";
    default: return "○ Ready";
  }
}

function renderTimelineItem(item: TimelineItem) {
  if (item.kind === "user") {
    return h("div", { key: item.id, class: "msg user" }, [
      h("div", { class: "role" }, [
        h("span", null, "You"),
        h("span", { class: "msg-time" }, formatClockTime(item.ts)),
      ]),
      h("div", null, item.text),
    ]);
  }
  if (item.kind === "assistant_text") {
    // 空文本的 assistant_text 段（比如工具调用后还没输出下一段文字）不渲染
    if (!item.text) return null;
    return h("div", { key: item.id, class: "msg assistant" }, [
      h("div", { class: "role" }, [
        h("span", null, "Warpcode"),
        h("span", { class: "msg-time" }, formatClockTime(item.ts)),
      ]),
      h("div", {
        class: "md",
        dangerouslySetInnerHTML: { __html: renderMarkdown(item.text) },
      }),
    ]);
  }
  // tool
  return h(ToolCard, { key: item.id, tool: item });
}

function PermissionBox(props: {
  prompt: PermissionPrompt;
  onApprove: () => void;
  onDeny: () => void;
}) {
  const { prompt, onApprove, onDeny } = props;
  return h("div", { class: "perm" }, [
    h("div", { style: "font-weight:600;margin-bottom:6px" },
      prompt.toolName ? `Allow ${prompt.toolName}?` : "Permission required"),
    h("div", { style: "margin-bottom:6px;font-size:12px" }, prompt.message),
    prompt.command
      ? h("pre", { class: "diff", style: "margin:4px 0" }, prompt.command)
      : null,
    prompt.diff
      ? h("pre", { class: "diff", style: "margin:4px 0;max-height:240px;overflow:auto" },
          prompt.diff.split("\n").map((line, i) => {
            let cls = "ctx";
            if (line.startsWith("+")) cls = "add";
            else if (line.startsWith("-")) cls = "del";
            else if (line.startsWith("@@")) cls = "hunk";
            return h("div", { key: i, class: `diff-line ${cls}` }, line);
          }))
      : null,
    prompt.path
      ? h("div", { style: "font-size:11px;opacity:0.7;margin:4px 0" }, prompt.path)
      : null,
    h("div", { style: "margin-top:8px;display:flex;gap:6px;" }, [
      h("button", { onClick: onApprove }, "Approve"),
      h("button", { class: "secondary", onClick: onDeny }, "Deny"),
    ]),
  ]);
}

// Re-export timeline item types
export type { TimelineItem, ToolItem };
