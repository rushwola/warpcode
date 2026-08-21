/**
 * Main chat UI: header bar + messages list + input box + permission prompt overlay.
 */

import { h, Fragment } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";

import { MentionPanel, detectMention, applyMentionSelection, type MentionState } from "../lib/mention.js";
import type { PermissionPrompt, PermissionMode, TodoItem, McpElicitationRequest, McpServerView, WorkspaceActivity } from "../../../../runtime/types.js";
// components/ → webview/ → vscode/ → entrypoints/ → src/ → runtime/types
import type { TimelineItem, ToolItem } from "./types.js";
import { ToolCard } from "./ToolCard.js";
import { TodoPanel } from "./TodoPanel.js";
import { McpElicitationForm } from "./McpElicitationForm.js";
import { WelcomeMessage } from "./WelcomeMessage.js";
import { renderMarkdown } from "../lib/markdown.js";
import { formatClockTime } from "../lib/time.js";
import { vscode as getApi } from "../lib/vscode.js";
import { ModelSelector, type SelectableModelOption, type CurrentModel } from "./ModelSelector.js";
import type { LspServerView } from "../../../../runtime/index.js";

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
  // v1.1.1：单一设置入口，可指定直达 tab（如未配置卡片直达 providers）。
  onOpenSettings: (tab?: "general" | "providers" | "credentials" | "mcp" | "lsp" | "features" | "config-file") => void;
  onOpenHistory: () => void;
  onNewSession: () => void;
  /** v1.0 MCP：待用户填写的 elicitation 表单（null 时不渲染）。 */
  elicitation: McpElicitationRequest | null;
  onDismissElicitation: () => void;
  /** v1.0 MCP：待审批的项目级 server（untrusted），在消息区顶部显示信任卡片。 */
  untrustedServers: McpServerView[];
  /** v1.1 LSP：server 状态快照，用于面板底部状态行的紧凑指示器。 */
  lspServers: LspServerView[];
  /** v1.2.1：当前活动编辑器 + 最近打开文件（用于输入框上方指示器）。null = 用户没打开文件。 */
  workspaceActivity: WorkspaceActivity | null;
  /** v1.2.1：UI 设置开关——是否显示活动编辑器指示器。false 时完全不渲染。 */
  showActiveEditorIndicator: boolean;
};

export function Chat(props: Props) {
  const {
    items, status, error, configured, permission, mode, version, sessionName, todos,
    currentModel, selectableModels, onSend, onCancel, onRespondPermission, onChangeMode,
    onSelectModel, onSetDefaultModel, onClear, onOpenSettings, onOpenHistory,
    onNewSession, elicitation, onDismissElicitation, untrustedServers, lspServers,
    workspaceActivity, showActiveEditorIndicator,
  } = props;
  const [input, setInput] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  // v1.2.1 PR 7：@ 提及补全状态。null = 面板未打开。
  const [mentionState, setMentionState] = useState<MentionState | null>(null);
  const mentionReqIdRef = useRef(0);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items]);

  // v1.2.1 PR 7：监听 host 返回的 find_file_results，更新 mention panel 内容。
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      const msg = e.data;
      if (msg?.type === "find_file_results" && typeof msg.requestId === "string") {
        // 简化：只接受最新一次请求的结果（reqId 匹配）
        if (msg.requestId === String(mentionReqIdRef.current)) {
          setMentionState((prev) => prev ? { ...prev, results: msg.results } : prev);
        }
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, []);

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
      // v1.2.1 PR 7：@ 提及面板打开时键盘导航优先于普通 send。
      if (mentionState && !e.isComposing) {
        if (e.key === "Escape") {
          e.preventDefault();
          setMentionState(null);
          return;
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMentionState((prev) => prev ? {
            ...prev,
            selectedIndex: prev.results.length === 0
              ? 0
              : (prev.selectedIndex + 1) % prev.results.length,
          } : prev);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setMentionState((prev) => prev ? {
            ...prev,
            selectedIndex: prev.results.length === 0
              ? 0
              : (prev.selectedIndex - 1 + prev.results.length) % prev.results.length,
          } : prev);
          return;
        }
        if ((e.key === "Enter" || e.key === "Tab") && mentionState.results.length > 0) {
          e.preventDefault();
          const picked = mentionState.results[mentionState.selectedIndex];
          if (picked) {
            const { value, caretOffset } = applyMentionSelection(input, mentionState, picked.path);
            setInput(value);
            setMentionState(null);
            // cursor 移回 textarea，next 没动 input selection——但 Preact 会在 value 变化后
            // 重新设置 caretOffset 需要 ref.get() + setSelectionRange；简化：让用户继续输入自然定位
            void caretOffset;
          }
          return;
        }
      }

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
    [submit, onClear, onChangeMode, input, mentionState],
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
          "aria-label": "New chat",
          "data-tooltip": "New chat",
        }, "+ New"),
        h("button", {
          key: "history",
          class: "secondary icon-btn",
          onClick: onOpenHistory,
          "aria-label": "History",
          "data-tooltip": "Chat history",
        }, "📜"),
        h("button", {
          key: "settings",
          class: "secondary icon-btn",
          onClick: () => onOpenSettings(),
          "aria-label": "Settings",
          "data-tooltip": "Settings",
        }, "⚙️"),
      ]),
    ]),
    h("div", { key: "msgs", ref: listRef, id: "messages" }, [
      // v1.0 MCP：未信任的项目级 server 卡片（非抢焦，用户可信任/本次放行/拒绝）。
      ...untrustedServers.map((s) =>
        h(UntrustedServerCard, {
          key: `trust-${s.id}`,
          server: s,
          onTrust: (scope) => api.postMessage({ type: "mcp_trust", id: s.id, scope }),
          onDeny: () => api.postMessage({ type: "mcp_deny", id: s.id }),
        }),
      ),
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
          h("button", { key: "btn", onClick: () => onOpenSettings("providers") }, "Open Settings"),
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
    // v1.0 MCP：server 发起的 elicitation 表单，内联在输入区上方（非抢焦弹窗）。
    elicitation
      ? h(McpElicitationForm, {
          key: "elicitation",
          request: elicitation,
          onClose: onDismissElicitation,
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
      /**
       * v1.2.1：活动编辑器指示器（输入框上方）。
       * 仅在 (a) 用户设置开关开启、(b) 活动编辑器非空时**整体渲染**——
       * 否则不输出 div（不要占位），让上面 composer-bar 视觉位置不动。
       * recent_files 列表折叠到 hover 弹窗（popover-like），避免占空间。
       */
      (showActiveEditorIndicator && workspaceActivity?.activeEditor)
        ? h("div", {
          key: "active-editor-indicator",
          class: "active-editor-indicator",
          title: showRecentFiles(workspaceActivity) ?? undefined,
        },
            h("span", { class: "active-editor-icon" }, "📄"),
            h("span", { class: "active-editor-path" },
              `${workspaceActivity.activeEditor.path}:${workspaceActivity.activeEditor.line}`,
            ),
            h("span", { class: "active-editor-lang" }, workspaceActivity.activeEditor.languageId),
          )
        : null,
      h("div", { key: "input-row", class: "input-row" }, [
        h("textarea", {
          key: "ta",
          value: input,
          placeholder: inputPlaceholder(status),
          onInput: (e: Event) => {
            const ta = e.target as HTMLTextAreaElement;
            const newValue = ta.value;
            setInput(newValue);
            // v1.2.1 PR 7：@ 触发检测。IME composition 中不触发（避免拼音字母误触）。
            const inputEvent = e as InputEvent;
            if (inputEvent.isComposing) return;
            const trigger = detectMention(newValue, ta.selectionStart ?? newValue.length);
            if (trigger && trigger.query !== mentionState?.query) {
              // query 变化 → 重新查询
              const reqId = ++mentionReqIdRef.current;
              // v1.2.1 PR 7：发 find_file_search 到 host（getApi() 是 lib/vscode.js 的 singleton）。
              // 之前误用 window.vscode.postMessage 是错的——vscode API 不挂在 window 上。
              getApi().postMessage({
                type: "find_file_search",
                requestId: String(reqId),
                query: trigger.query,
                limit: 10,
              });
              setMentionState({
                anchorOffset: trigger.anchorOffset,
                query: trigger.query,
                results: [],  // 初始空，等异步返回
                selectedIndex: 0,
              });
            } else if (!trigger && mentionState) {
              setMentionState(null);
            }
          },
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
      // v1.2.1 PR 7：@ 提及补全面板（紧跟输入行下方，textarea 失去焦点也不隐藏——鼠标点击捕获 mousedown）。
      h(MentionPanel, {
        key: "mention-panel",
        state: mentionState,
        onSelect: (path: string) => {
          if (!mentionState) return;
          const { value } = applyMentionSelection(input, mentionState, path);
          setInput(value);
          setMentionState(null);
        },
      }),
      // 状态行：运行时状态文案 + v1.1 LSP 指示器（点击弹原生 quick pick）。
      h("div", { key: "status", class: "composer-status" }, [
        h("span", { key: "label" }, statusLabel(status)),
        h(LspStatusChip, { key: "lsp", servers: lspServers }),
      ]),
    ]),
  ]);
}

/**
 * v1.1 LSP 紧凑指示器：只在至少有一个 server 被触发（starting 带 root / ready / error）时显示。
 * 与原生状态栏口径一致；点击请求 host 弹 server 列表 quick pick（设置入口也在其中）。
 * 未被触发的内置 server 不显示——它们是懒启动的，显示一长串 idle 没有意义。
 */
function LspStatusChip({ servers }: { servers: LspServerView[] }) {
  const active = servers.filter(
    (s) => s.status !== "disabled" && (s.status !== "starting" || s.root || s.error),
  );
  if (active.length === 0) return null;

  const ready = active.filter((s) => s.status === "ready").length;
  const starting = active.filter((s) => s.status === "starting").length;
  const failed = active.filter((s) => s.status === "error").length;

  const parts: string[] = [];
  if (ready) parts.push(`${ready}✓`);
  if (starting) parts.push(`${starting}⏳`);
  if (failed) parts.push(`${failed}✗`);

  // tooltip 汇总每个 server 的名字与状态。
  const tooltip = active
    .map((s) => {
      const mark = s.status === "ready" ? "✓" : s.status === "error" ? "✗" : "⏳";
      return `${mark} ${s.name}${s.error ? ` — ${s.error}` : ""}`;
    })
    .join("\n");

  return h("button", {
    class: `lsp-chip${failed > 0 ? " has-error" : ""}`,
    title: tooltip,
    onClick: () => api.postMessage({ type: "show_lsp_status" }),
  }, `⎈ LSP ${parts.join(" ")}`);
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

/**
 * v1.2.1：把 recentFiles 列表格式化成 tooltip 字符串（hover indicator 可见）。
 * 返回 undefined 时不设置 title（hover 无提示）。
 */
function showRecentFiles(activity: WorkspaceActivity | null): string | undefined {
  if (!activity || activity.recentFiles.length === 0) return undefined;
  const lines = activity.recentFiles.slice(0, 8).map((r) => `  ${r.path}`);
  return `Recently opened:\n${lines.join("\n")}`;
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

/**
 * v1.0 MCP：未信任 server 的审批卡片。
 *
 * 非抢焦（不弹 Modal、不抢输入焦点），展示 server id、command/url 与来源，
 * 三个动作：Trust & Connect（持久化指纹）/ This Session（仅本次）/ Deny（拒绝并记住）。
 */
function UntrustedServerCard({
  server,
  onTrust,
  onDeny,
}: {
  server: McpServerView;
  onTrust: (scope: "persist" | "session") => void;
  onDeny: () => void;
}) {
  return h("div", { class: "perm mcp-trust-card" }, [
    h("div", { key: "t", style: "font-weight:600;margin-bottom:4px" },
      `Trust MCP server "${server.id}"?`),
    h("div", { key: "d", style: "font-size:12px;opacity:0.9;margin-bottom:6px" },
      `This ${server.transport} server is declared by this project (source: ${server.source}) and has not been approved yet. It can run tools on your behalf.`),
    h("pre", { key: "ep", class: "diff", style: "margin:4px 0" }, server.endpoint),
    h("div", { key: "actions", style: "margin-top:8px;display:flex;gap:6px;flex-wrap:wrap" }, [
      h("button", { key: "persist", onClick: () => onTrust("persist") }, "Trust & Connect"),
      h("button", { key: "session", class: "secondary", onClick: () => onTrust("session") }, "This Session"),
      h("button", { key: "deny", class: "secondary", onClick: onDeny }, "Deny"),
    ]),
  ]);
}
