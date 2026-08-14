/**
 * Main chat UI: header bar + messages list + input box + permission prompt overlay.
 */

import { h, Fragment } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { PermissionPrompt, PermissionMode, TodoItem } from "../../../../runtime/types.js";
// components/ → webview/ → vscode/ → entrypoints/ → src/ → runtime/types
import type { TimelineItem, ToolItem } from "./types.js";
import { ToolCard } from "./ToolCard.js";
import { TodoPanel } from "./TodoPanel.js";
import { WelcomeMessage } from "./WelcomeMessage.js";
import { renderMarkdown } from "../lib/markdown.js";
import { formatClockTime } from "../lib/time.js";

import { vscode as getApi } from "../lib/vscode.js";
import { ModelSelector, type SelectableModelOption, type CurrentModel } from "./ModelSelector.js";
const api = getApi();

type Props = {
  items: TimelineItem[];
  status: string;
  error: string | null;
  /** v0.21：配置是否就绪（null=尚未加载）；false 时显示"未配置"引导卡片。 */
  configured: boolean | null;
  permission: { requestId: string; prompt: PermissionPrompt } | null;
  mode: PermissionMode;
  version: string;
  sessionName: string | null;
  todos: TodoItem[];
  /** v0.21：当前会话正在使用的模型（null=runtime 尚未就绪）。 */
  currentModel: CurrentModel | null;
  /** v0.21：模型选择器可选项（catalog + jsonc 声明 + 默认模型）。 */
  selectableModels: SelectableModelOption[];
  onSend: (text: string) => void;
  onCancel: () => void;
  onRespondPermission: (approved: boolean) => void;
  onChangeMode: (mode: PermissionMode) => void;
  onSelectModel: (ref: string) => void;
  onSetDefaultModel: (ref: string) => void;
  onClear: () => void;
  onOpenSettings: () => void;
  onOpenHistory: () => void;
  onNewSession: () => void;
};

export function Chat(props: Props) {
  const {
    items, status, error, configured, permission, mode, version, sessionName, todos,
    currentModel, selectableModels, onSend, onCancel, onRespondPermission, onChangeMode,
    onSelectModel, onSetDefaultModel, onClear, onOpenSettings, onOpenHistory, onNewSession,
  } = props;
  const [input, setInput] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items]);

  const submit = useCallback(() => {
    // v0.19 阶段 3：不再因 permission 阻止发送——运行中/审批中发消息 = 中断重发。
    // aborting 下输入框已禁用，不会走到这里。
    const text = input.trim();
    if (!text) return;
    onSend(text);
    setInput("");
  }, [input, onSend]);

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
    // v0.21：未配置模型时显示引导卡片（附"打开设置"按钮），不自动抢焦点跳设置页。
    configured === false
      ? h("div", { key: "not-configured", class: "not-configured-card" }, [
          h("div", { key: "t", style: "font-weight:600;margin-bottom:4px" }, "Warpcode isn't configured yet"),
          h("div", { key: "d", style: "opacity:0.85;margin-bottom:8px;font-size:12px" },
            "Choose a model and add its provider API key in Settings to start chatting."),
          h("button", { key: "btn", onClick: onOpenSettings }, "Open Settings"),
        ])
      : error
        ? h("div", { key: "err", class: "error-banner" }, `⚠️ ${error}`)
        : null,
    permission
      ? h(PermissionBox, {
          key: "perm",
          prompt: permission.prompt,
          onApprove: () => onRespondPermission(true),
          onDeny: () => onRespondPermission(false),
        })
      : null,
    h(TodoPanel, { key: "todos", items: todos }),
    h("div", { key: "input-area" }, [
      // 底部控制条：模型选择（左，flex 撑开）+ 权限模式（右）。两者都是"发送前的本轮控制项"，
      // 放在输入框上方符合 coding agent 的习惯；未配置模型时模型选择器隐藏，改由引导卡片引导。
      h("div", { key: "composer-bar", class: "composer-bar" }, [
        configured !== false
          ? h(ModelSelector, {
              key: "model",
              current: currentModel,
              models: selectableModels,
              onSelect: onSelectModel,
              onSetDefault: onSetDefaultModel,
              onOpenSettings,
            })
          : null,
        mode
          ? h("label", { key: "perm", class: "perm-field", title: "Permission mode" }, [
              "Permission",
              h("select", {
                  value: mode,
                  onChange: (e: Event) => onChangeMode((e.target as HTMLSelectElement).value as PermissionMode),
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
      h("div", { key: "input-row", class: "input-row" }, [
        h("textarea", {
          key: "ta",
          value: input,
          placeholder: inputPlaceholder(status),
          onInput: (e: Event) => setInput((e.target as HTMLTextAreaElement).value),
          onKeyDown,
          disabled: isInputDisabled(status),
          rows: 3,
        }),
        // v0.19 阶段 3：发送/Stop 按钮按状态互换（design §9-2）。
        //   idle/error -> ▲ Send（与 Enter 等价）
        //   running/waiting_permission -> ■ Stop（纯中断）
        //   aborting -> ⏳ spinner（清理中，禁用）
        (status === "running" || status === "waiting_permission"
          ? h("button", {
              key: "stop",
              class: "icon-btn",
              onClick: onCancel,
              title: "Stop (Esc)",
              style: "height:fit-content;padding:6px 10px",
            }, "■")
          : status === "aborting"
            ? h("button", {
                key: "stopping",
                class: "icon-btn",
                disabled: true,
                title: "Stopping",
                style: "height:fit-content;padding:6px 10px;opacity:0.6",
              }, "⏳")
            : h("button", {
                key: "send",
                class: "icon-btn",
                onClick: submit,
                title: "Send",
                style: "height:fit-content;padding:6px 10px",
              }, "▲")),
      ]),
      // 状态行：只显示运行时状态文案（模型/权限已上移到 composer-bar）。
      h("div", { key: "status", class: "composer-status" }, statusLabel(status)),
    ]),
  ]);
}

function statusLabel(status: string): string {
  switch (status) {
    case "idle": return "○ Ready";
    // v0.19：thinking/tooling 统一收敛为 running（status 唯一真相源）。
    // 二级细节（Thinking vs Running tool）可由 toolCall 事件补充，但 status 本身唯一。
    case "running": return "● Working...";
    case "waiting_permission": return "● Waiting for approval";
    case "aborting": return "● Stopping...";
    case "error": return "● Error";
    // 未知状态兜底：未来 runtime 新增 status 而 UI 未及时更新时不至于显示空白。
    default: return "○ Ready";
  }
}

/**
 * v0.19 阶段 3：运行中保持输入可用（中断重发），仅 aborting 过渡态短暂禁用。
 *
 * runtime 已在 sendUserMessage 层拒绝并发（抛 RuntimeBusyError）；host 的 send_message
 * 对运行中发送做 cancelTurn -> sendUserMessage 两步编排，实现"停下并听我说"。
 * waiting_permission 下也能输入（隐式取消待审批 + 中断 + 发新消息，design §5.2）。
 */
function isInputDisabled(status: string): boolean {
  return status === "aborting";
}

/** placeholder 随状态变化，让用户清楚当前能否输入、按 Enter 会发生什么。 */
function inputPlaceholder(status: string): string {
  switch (status) {
    case "running":
      return "Agent is working... Enter to interrupt and send, Shift+Enter for newline";
    case "waiting_permission":
      return "Waiting for approval... (send to cancel and redirect)";
    case "aborting":
      return "Stopping...";
    case "error":
      return "Ask anything... (previous turn errored, ready to continue)";
    default:
      return "Ask anything... (Enter to send, Shift+Enter for newline, / for commands)";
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
