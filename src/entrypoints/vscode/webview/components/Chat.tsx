/**
 * Main chat UI: messages list + input box + permission prompt overlay.
 */

import { h, Fragment } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { PermissionPrompt, PermissionMode } from "../../../../runtime/types.js";
// components/ → webview/ → vscode/ → entrypoints/ → src/ → runtime/types
import type { ChatMessage, ToolInvocation } from "./types.js";
import { ToolCard } from "./ToolCard.js";

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
};
const vscode = acquireVsCodeApi();

type Props = {
  messages: ChatMessage[];
  status: string;
  error: string | null;
  permission: { requestId: string; prompt: PermissionPrompt } | null;
  mode: PermissionMode | null;
  onSend: (text: string) => void;
  onRespondPermission: (approved: boolean) => void;
  onChangeMode: (mode: PermissionMode) => void;
  onClear: () => void;
};

export function Chat(props: Props) {
  const { messages, status, error, permission, mode, onSend, onRespondPermission, onChangeMode, onClear } = props;
  const [input, setInput] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const submit = useCallback(() => {
    if (permission) return;
    const text = input.trim();
    if (!text) return;
    onSend(text);
    setInput("");
  }, [input, onSend, permission]);

  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    },
    [submit],
  );

  return h(Fragment, null, [
    h("div", { key: "msgs", ref: listRef, id: "messages" }, [
      messages.length === 0
        ? h("p", {
            key: "empty",
            style: "opacity:0.7;font-size:12px;",
          }, "Send a message to start. Example: 你好，请介绍一下这个项目。")
        : messages.map((m) => renderMessage(m)),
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
        h("button", { key: "clear", class: "secondary", onClick: onClear, style: "font-size:11px" }, "Clear"),
      ]),
      h("textarea", {
        key: "ta",
        value: input,
        placeholder: permission ? "Waiting for your approval..." : "Ask anything... (Enter to send, Shift+Enter for newline)",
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

function renderMessage(m: ChatMessage) {
  if (m.role === "user") {
    return h("div", { key: m.id, class: "msg user" }, [
      h("div", { class: "role" }, "You"),
      h("div", null, m.text),
    ]);
  }
  return h("div", { key: m.id, class: "msg assistant" }, [
    h("div", { class: "role" }, "Warpcode"),
    m.text ? h("div", { class: "delta" }, m.text) : null,
    ...m.tools.map((t) => h(ToolCard, { key: t.toolCallId, tool: t })),
  ]);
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
      ? h("pre", { style: "margin:4px 0" }, prompt.command)
      : null,
    prompt.diff
      ? h("pre", { style: "margin:4px 0;max-height:200px;overflow:auto" }, prompt.diff)
      : null,
    h("div", null, [
      h("button", { onClick: onApprove }, "Approve"),
      h("button", { class: "secondary", onClick: onDeny, style: "margin-left:6px" }, "Deny"),
    ]),
  ]);
}

// Re-export for message type
export type { ChatMessage, ToolInvocation };
