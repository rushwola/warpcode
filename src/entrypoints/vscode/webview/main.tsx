/**
 * Webview entry: renders the Preact chat UI.
 *
 * This file gets bundled separately (via esbuild) into
 * vscode/dist/webview.js and loaded by the provider's HTML.
 */

import { render, h } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import type { HostToWebviewMessage } from "./runtime-host.js";
import { Chat } from "./components/Chat.js";
import { SettingsPage } from "./components/SettingsPage.js";
import { SessionHistoryPage } from "./components/SessionHistoryPage.js";
import type { PermissionPrompt, PermissionMode, TodoItem } from "../../../runtime/types.js";
import type { TimelineItem } from "./components/types.js";
import type { UiSettingsPayload } from "./runtime-host.js";

type PermissionRequest = {
  requestId: string;
  prompt: PermissionPrompt;
};

import { vscode } from "./lib/vscode.js";
const api = vscode();

/**
 * 把 UI 设置应用到 document.documentElement 上（CSS 变量）。
 * 这样 CSS 里直接用 var(--chat-font-size) 等就能响应设置变化。
 */
function applyUiSettings(s: UiSettingsPayload): void {
  const root = document.documentElement;
  root.style.setProperty("--chat-font-size", `${s.chatFontSize}px`);
  root.style.setProperty("--input-font-size", `${s.inputFontSize}px`);
  root.style.setProperty("--msg-max-width", `${s.messageWidthPercent}%`);
  root.classList.toggle("compact-mode", s.compactMode);
  root.classList.toggle("show-timestamps", s.showTimestamps);
}

export function App() {
  const [items, setItems] = useState<TimelineItem[]>([]);
  const [status, setStatus] = useState<string>("idle");
  const [error, setError] = useState<string | null>(null);
  const [permission, setPermission] = useState<PermissionRequest | null>(null);
  // 初始值用 "default" 兜底，host 会在 initial_state 里带上真正的项目默认 mode；
  // runtime 启动后还会再发 mode_changed 同步一次，三者一致即可。
  const [mode, setMode] = useState<PermissionMode>("default");
  // 当前视图：chat / settings / history
  const [view, setView] = useState<"chat" | "settings" | "history">("chat");
  // 版本号由 host 在 initial_state 中下发
  const [version, setVersion] = useState<string>("");
  // 当前会话名称（null 表示未命名/无名称未启动，标题显示 "New chat"
  const [sessionName, setSessionName] = useState<string | null>(null);
  // 当前任务列表（runtime 全量覆盖推送；空数组 = 无任务，面板自动隐藏）。
  const [todos, setTodos] = useState<TodoItem[]>([]);

  useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      // eslint-disable-next-line no-console
      console.log("[warpcode-webview] received", msg?.type);
      switch (msg.type) {
        case "initial_state":
          setVersion(msg.version ?? "");
          if (msg.uiSettings) applyUiSettings(msg.uiSettings);
          // 让 mode 选择器在首屏（runtime 还懒加载着）就显示正确的项目默认值。
          setMode(msg.mode);
          break;
        case "runtime_ready":
          setError(null);
          break;
        case "runtime_failed":
          setError(msg.error);
          break;
        case "config_saved":
          // 设置页自己处理保存反馈，这里不用做什么
          break;
        case "session_switched":
          // 会话切换完成（新建或恢复），切回 chat 视图并清空消息
          setItems([]);
          setError(null);
          setTodos([]);
          setSessionName(msg.name ?? null);
          // 只有新建会话（空 sessionId）时才强制切回 chat；
          // resume 时已经在切换流程里处理视图了
          if (!msg.sessionId) {
            setView("chat");
          }
          break;
        case "session_renamed":
          setSessionName(msg.name);
          break;
        case "user_message": {
          // 收到用户消息时，先把之前还在 streaming 的 assistant_text 标为 done
          setItems((prev) => [
            ...prev.map((it) =>
              it.kind === "assistant_text" && !it.done ? { ...it, done: true } : it,
            ),
            {
              id: crypto.randomUUID(),
              kind: "user",
              text: msg.text,
              ts: Date.now(),
            },
          ]);
          break;
        }
        case "assistant_delta": {
          setItems((prev) => {
            const last = prev[prev.length - 1];
            // 如果最后一项是未完成的 assistant_text，直接 append
            if (last && last.kind === "assistant_text" && !last.done) {
              const newText = last.text + msg.text;
              return prev.map((it, i) =>
                i === prev.length - 1 && it.kind === "assistant_text"
                  ? { ...it, text: newText }
                  : it,
              );
            }
            // 否则新建一段 assistant_text
            return [
              ...prev,
              {
                id: crypto.randomUUID(),
                kind: "assistant_text",
                text: msg.text,
                done: false,
                ts: Date.now(),
              },
            ];
          });
          break;
        }
        case "assistant_done":
        case "turn_complete":
        case "turn_aborted": {
          // 流式结束（含被中断）：把最后一段未完成的 assistant_text 标为 done
          setItems((prev) =>
            prev.map((it, i) =>
              i === prev.length - 1 && it.kind === "assistant_text" && !it.done
                ? { ...it, done: true }
                : it,
            ),
          );
          break;
        }
        case "tool_started": {
          setItems((prev) => {
            // 工具调用出现时，把正在 streaming 的 assistant_text 先标为 done
            // （工具调用后可能还有文字，那时会新建一段）
            const withClosedText = prev.map((it, i) =>
              i === prev.length - 1 && it.kind === "assistant_text" && !it.done
                ? { ...it, done: true }
                : it,
            );
            return [
              ...withClosedText,
              {
                id: crypto.randomUUID(),
                kind: "tool",
                toolCallId: msg.toolCallId,
                name: msg.name,
                input: msg.input,
                status: "running",
              },
            ];
          });
          break;
        }
        case "tool_finished": {
          setItems((prev) =>
            prev.map((it) => {
              if (it.kind !== "tool" || it.toolCallId !== msg.toolCallId) return it;
              return {
                ...it,
                status: msg.isError ? "failed" : "succeeded",
                output: msg.content,
                isError: msg.isError,
                durationMs: msg.durationMs,
              };
            }),
          );
          break;
        }
        case "permission_requested":
          setPermission({ requestId: msg.requestId, prompt: msg.prompt });
          break;
        case "permission_resolved":
          setPermission(null);
          break;
        case "status":
          setStatus(msg.status);
          break;
        case "error":
          setError(msg.message);
          break;
        case "mode_changed":
          setMode(msg.mode);
          break;
        case "usage":
          break;
        case "todo_updated":
          // runtime 全量覆盖推送当前任务列表，直接替换；空数组时 TodoPanel 自行隐藏。
          setTodos(msg.items);
          break;
        case "ui_settings_data":
          // UI 设置保存后回发，实时应用到 DOM
          applyUiSettings(msg.settings);
          break;
      }
    };
    window.addEventListener("message", handler);
    // 主动通知 host "我加载好了"，host 会回发 initial_state（版本号、UI 设置等）。
    // 用请求-响应模式而非 host 主动推送，是为了覆盖 Cmd+R 重载场景：
    // 重载后 webview 重新加载，会再次发送 webview_ready，保证 CSS 变量等被重新注入。
    api.postMessage({ type: "webview_ready" });
    return () => window.removeEventListener("message", handler);
  }, []);

  const send = useCallback((text: string) => {
    if (!text.trim()) return;
    api.postMessage({ type: "send_message", text });
  }, []);

  // v0.19：Stop 按钮 -> 中断当前 turn（纯中断，不发新消息）。
  const cancel = useCallback(() => {
    api.postMessage({ type: "cancel" });
  }, []);

  // Esc 中断当前 turn：仅在 chat 视图且 turn 运行中（running/waiting_permission）生效，
  // 语义与点 ■ 按钮完全一致。用 window 级监听，保证焦点不在输入框时也能用。
  // 不拦截 IME 组字中的 Esc（用户可能在用 Esc 取消输入法候选词）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (view !== "chat") return;
      if (status !== "running" && status !== "waiting_permission") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [view, status, cancel]);

  const respondPermission = useCallback((approved: boolean) => {
    if (!permission) return;
    api.postMessage({
      type: "permission_response",
      requestId: permission.requestId,
      approved,
    });
  }, [permission]);

  const setPermissionMode = useCallback((m: PermissionMode) => {
    api.postMessage({ type: "set_mode", mode: m });
  }, []);

  const clearChat = useCallback(() => {
    setItems([]);
    setError(null);
    api.postMessage({ type: "clear" });
  }, []);

  const openSettings = useCallback(() => setView("settings"), []);
  const closeSettings = useCallback(() => setView("chat"), []);
  const openHistory = useCallback(() => setView("history"), []);
  const closeHistory = useCallback(() => setView("chat"), []);

  // 新建会话：通知 host dispose 旧 runtime，清空本地消息和会话名
  const handleNewSession = useCallback(() => {
    setItems([]);
    setError(null);
    setTodos([]);
    setSessionName(null);
    api.postMessage({ type: "new_session" });
  }, []);

  // 恢复会话：通知 host 恢复指定 session
  const handleResumeSession = useCallback((sessionId: string) => {
    setItems([]);
    setError(null);
    setTodos([]);
    api.postMessage({ type: "resume_session", sessionId });
    setView("chat");
  }, []);

  if (view === "settings") {
    return h(SettingsPage, { onBack: closeSettings });
  }

  if (view === "history") {
    return h(SessionHistoryPage, { onBack: closeHistory, onResume: handleResumeSession });
  }

  return h(Chat, {
    items,
    status,
    error,
    permission,
    mode,
    version,
    sessionName,
    todos,
    onSend: send,
    onCancel: cancel,
    onRespondPermission: respondPermission,
    onChangeMode: setPermissionMode,
    onClear: clearChat,
    onOpenSettings: openSettings,
    onOpenHistory: openHistory,
    onNewSession: handleNewSession,
  });
}

// Mount
const el = document.getElementById("app");
if (el) render(h(App, null), el);
