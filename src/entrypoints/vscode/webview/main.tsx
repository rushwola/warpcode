/**
 * Webview entry: renders the Preact chat UI.
 *
 * This file gets bundled separately (via esbuild) into
 * vscode/dist/webview.js and loaded by the provider's HTML.
 */

import { render, h } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import type { HostToWebviewMessage, UiSettingsPayload } from "./runtime-host.js";
import { Chat } from "./components/Chat.js";
import { SettingsPage, type SettingsTab } from "./components/SettingsPage.js";
import { SessionHistoryPage } from "./components/SessionHistoryPage.js";
import { McpElicitationForm } from "./components/McpElicitationForm.js";
import type { SelectableModelOption, CurrentModel } from "./components/ModelSelector.js";
import type {
  PermissionPrompt,
  PermissionMode,
  TodoItem,
  McpElicitationRequest,
  McpServerView,
} from "../../../runtime/types.js";
import type { McpToolDescriptor, LspServerView } from "../../../runtime/index.js";
import type { TimelineItem } from "./components/types.js";
import type { WorkspaceActivity } from "../../../runtime/types.js";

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

/** UI 设置的兜底默认值；host 回发 initial_state/ui_settings_data 后会被覆盖。 */
// 与宿主 DEFAULT_UI_SETTINGS（ui-settings.ts）保持一致；仅作为 initial_state 到达前的瞬时回显。
const DEFAULT_UI_SETTINGS: UiSettingsPayload = {
  chatFontSize: 13,
  inputFontSize: 13,
  messageWidthPercent: 100,
  showTimestamps: false,
  compactMode: false,
  showActiveEditorIndicator: true,
};

export function App() {
  const [items, setItems] = useState<TimelineItem[]>([]);
  const [status, setStatus] = useState<string>("idle");
  const [error, setError] = useState<string | null>(null);
  const [permission, setPermission] = useState<PermissionRequest | null>(null);
  // 初始值用 "default" 兜底，host 会在 initial_state 里带上真正的项目默认 mode；
  // runtime 启动后还会再发 mode_changed 同步一次，三者一致即可。
  const [mode, setMode] = useState<PermissionMode>("default");
  // 当前视图：chat / settings / history（MCP 已并入设置页的一个 tab）。
  const [view, setView] = useState<"chat" | "settings" | "history">("chat");
  // 设置页左导航当前选中的 tab（由 openSettings(tab) 指定，默认通用）。
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  // UI 外观设置：除了写 CSS 变量即时生效，还存在 state 里供通用 tab 回显。
  const [uiSettings, setUiSettings] = useState<UiSettingsPayload>(DEFAULT_UI_SETTINGS);
  // 版本号由 host 在 initial_state 中下发
  const [version, setVersion] = useState<string>("");
  // v1.2.1：当前活动编辑器状态（用于 Chat.tsx 输入框上方的指示器）。
  const [workspaceActivity, setWorkspaceActivity] = useState<WorkspaceActivity | null>(null);
  // 当前会话名称（null 表示未命名/无名称未启动，标题显示 "New chat"
  const [sessionName, setSessionName] = useState<string | null>(null);
  // 当前任务列表（runtime 全量覆盖推送；空数组 = 无任务，面板自动隐藏）。
  const [todos, setTodos] = useState<TodoItem[]>([]);
  // v0.21：配置是否就绪（model + 主 provider 凭证）。首屏据此显示"未配置"引导卡片。
  const [configured, setConfigured] = useState<boolean | null>(null);
  // v0.21：当前会话正在使用的模型（runtime 启动/切换时下发）。
  const [currentModel, setCurrentModel] = useState<CurrentModel | null>(null);
  // v0.21：模型选择器候选项（catalog + jsonc 声明 + 当前默认），随 config_state 下发。
  const [selectableModels, setSelectableModels] = useState<SelectableModelOption[]>([]);
  // v1.0 MCP：server 列表（脱敏视图 + 工具描述符）与 elicitation 表单状态。
  const [mcpServers, setMcpServers] = useState<
    Array<{ server: McpServerView; tools: McpToolDescriptor[] }>
  >([]);
  const [elicitation, setElicitation] = useState<McpElicitationRequest | null>(null);
  // v1.1 LSP：language server 列表快照（常驻服务推送，状态栏/设置页用）。
  const [lspServers, setLspServers] = useState<LspServerView[]>([]);

  useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      // eslint-disable-next-line no-console
      console.log("[warpcode-webview] received", msg?.type);
      switch (msg.type) {
        case "initial_state":
          setVersion(msg.version ?? "");
          if (msg.uiSettings) {
            applyUiSettings(msg.uiSettings);
            setUiSettings(msg.uiSettings);
          }
          // 让 mode 选择器在首屏（runtime 还懒加载着）就显示正确的项目默认值。
          setMode(msg.mode);
          // v1.2.1：初始活动编辑器状态（用于活动指示器首屏渲染）。
          if (msg.workspaceActivity !== undefined) {
            setWorkspaceActivity(msg.workspaceActivity);
          }
          break;
        case "workspace_activity":
          // v1.2.1：活动编辑器状态更新（用户切换文件、关闭文件等）。
          setWorkspaceActivity(msg.activity);
          break;
        case "runtime_ready":
          setError(null);
          break;
        case "runtime_failed":
          setError(msg.error);
          break;
        case "session_switched":
          // 会话切换完成（新建或恢复），切回 chat 视图并清空消息
          setItems([]);
          setError(null);
          setTodos([]);
          setElicitation(null);
          setSessionName(msg.name ?? null);
          // 注意：不要在这里清空 currentModel——host 在启动时先下发 model_changed 再下发
          // session_switched，清空会把刚 seed 的模型抹掉导致选择器空白。新 runtime 的
          // model_changed 是模型选中态的唯一真相源，会在就绪时下发正确值。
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
                // v1.0 MCP：附带 server badge / destructive 标记（仅 MCP 投影工具）。
                ...(msg.mcp ? { mcp: msg.mcp } : {}),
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
        case "model_changed":
          // v0.21：会话模型切换（含 runtime 启动后的首次 seed）。刷新选择器选中态。
          setCurrentModel({
            ref: msg.model.ref,
            providerId: msg.model.providerId,
            modelId: msg.model.modelId,
            upstreamModelId: msg.model.upstreamModelId,
          });
          break;
        case "usage":
          break;
        case "todo_updated":
          // runtime 全量覆盖推送当前任务列表，直接替换；空数组时 TodoPanel 自行隐藏。
          setTodos(msg.items);
          break;
        case "ui_settings_data":
          // UI 设置保存后回发，实时应用到 DOM 并存入 state 供通用 tab 回显。
          applyUiSettings(msg.settings);
          setUiSettings((prev) => ({ ...prev, ...msg.settings }));
          break;
        case "config_state": {
          // v0.21：记录配置就绪状态，未配置时 Chat 显示引导卡片；同时更新模型下拉选项。
          setConfigured(msg.configured);
          const models = msg.models ?? [];
          setSelectableModels(models);
          // runtime 启动前（懒加载）用配置里的默认模型 seed 选择器，避免首条消息前选择器空白。
          // 已有 runtime 上报的模型时不覆盖（model_changed 是会话模型的真相源）。
          if (msg.model) {
            const slash = msg.model.indexOf("/");
            if (slash > 0) {
              const providerId = msg.model.slice(0, slash);
              const modelId = msg.model.slice(slash + 1);
              // 配置里的 model 可能裸写上游 id（而非 models map 里的别名）。若候选里有同
              // provider 且 upstreamModelId 命中的条目，用它的别名 ref 作为 seed，这样
              // pre-runtime 阶段选择器就能正确高亮别名条目，不会闪一个重复项。
              const match = models.find(
                (m) => m.providerId === providerId && m.upstreamModelId === modelId,
              );
              const seeded: CurrentModel = match
                ? {
                    ref: match.ref,
                    providerId: match.providerId,
                    modelId: match.modelId,
                    upstreamModelId: match.upstreamModelId,
                  }
                : { ref: msg.model, providerId, modelId, upstreamModelId: modelId };
              setCurrentModel((prev) => prev ?? seeded);
            }
          }
          break;
        }
        case "config_saved":
          // 写配置后重新拉取就绪状态（host 已 dispose runtime，下条消息重建）。
          api.postMessage({ type: "get_config_state" });
          // v1.0 MCP：写 mcp 配置后也刷新 server 列表（配置视图兜底，runtime 重建后再推活状态）。
          api.postMessage({ type: "mcp_list" });
          break;
        case "mcp_servers":
          setMcpServers(msg.servers);
          break;
        case "mcp_server_status":
          // 单条状态增量：替换对应 server 条目。
          setMcpServers((prev) => {
            const idx = prev.findIndex((e) => e.server.id === msg.server.id);
            const next = [...prev];
            if (idx >= 0) next[idx] = { server: msg.server, tools: msg.tools };
            else next.push({ server: msg.server, tools: msg.tools });
            return next;
          });
          break;
        case "mcp_tools_changed":
          setMcpServers((prev) =>
            prev.map((e) =>
              e.server.id === msg.serverId ? { ...e, tools: msg.tools } : e,
            ),
          );
          break;
        case "mcp_elicitation":
          setElicitation(msg.request);
          break;
        case "mcp_auth_started":
          // 浏览器授权已打开；MCP server 状态会在重连成功后经 mcp_servers 刷新。
          // 这里不做额外 UI（控制台可见），避免重复弹窗。
          // eslint-disable-next-line no-console
          console.log("[warpcode] MCP auth started:", msg.authUrl);
          break;
        case "lsp_servers":
          // v1.1 LSP：全量快照替换（常驻服务在任一 server 状态变化时推送）。
          setLspServers(msg.servers);
          break;
        case "navigate":
          // 宿主（状态栏 quick pick）请求切换顶层视图；settings 可带 tab 直达指定页。
          if (msg.target === "settings") setSettingsTab(msg.tab ?? "general");
          setView(msg.target);
          break;
      }
    };
    window.addEventListener("message", handler);
    // 主动通知 host "我加载好了"，host 会回发 initial_state（版本号、UI 设置等）。
    // 用请求-响应模式而非 host 主动推送，是为了覆盖 Cmd+R 重载场景：
    // 重载后 webview 重新加载，会再次发送 webview_ready，保证 CSS 变量等被重新注入。
    api.postMessage({ type: "webview_ready" });
    // v0.21：拉取一次配置就绪状态，用于首屏未配置引导卡片。
    api.postMessage({ type: "get_config_state" });
    // v1.0 MCP：拉取一次 server 列表（runtime 未启动时 host 用配置视图兜底）。
    api.postMessage({ type: "mcp_list" });
    // v1.1 LSP：拉取一次 language server 快照（常驻服务的首推可能早于监听器挂载）。
    api.postMessage({ type: "lsp_list" });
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

  // v0.21：切换当前会话模型（不写配置，下一条消息生效）。
  const selectModel = useCallback((ref: string) => {
    api.postMessage({ type: "set_model", ref });
  }, []);

  // v0.21：把当前模型持久化为项目默认（host 先写 jsonc 再实时切换）。
  const setDefaultModel = useCallback((ref: string) => {
    api.postMessage({ type: "set_model", ref, persist: true });
  }, []);

  const clearChat = useCallback(() => {
    setItems([]);
    setError(null);
    api.postMessage({ type: "clear" });
  }, []);

  // v1.1.1：MCP 与 ⚙️ 设置已合并为单一设置入口，可选指定打开的 tab。
  const openSettings = useCallback((tab: SettingsTab = "general") => {
    setSettingsTab(tab);
    setView("settings");
  }, []);
  const closeSettings = useCallback(() => setView("chat"), []);
  const openHistory = useCallback(() => setView("history"), []);
  const closeHistory = useCallback(() => setView("chat"), []);
  const dismissElicitation = useCallback(() => setElicitation(null), []);

  // 新建会话：通知 host dispose 旧 runtime，清空本地消息和会话名
  const handleNewSession = useCallback(() => {
    setItems([]);
    setError(null);
    setTodos([]);
    setSessionName(null);
    // 清空会话模型选中态，并重新拉 config_state 用配置默认值 seed（新会话从默认模型开始）。
    setCurrentModel(null);
    api.postMessage({ type: "new_session" });
    api.postMessage({ type: "get_config_state" });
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
    return h(SettingsPage, {
      tab: settingsTab,
      onTabChange: setSettingsTab,
      onClose: closeSettings,
      uiSettings,
      mcpServers,
      lspServers,
    });
  }

  if (view === "history") {
    return h(SessionHistoryPage, { onBack: closeHistory, onResume: handleResumeSession });
  }

  // v1.0 MCP：待审批（untrusted）的项目级 server，在 chat 顶部显示非抢焦信任卡片。
  const untrustedServers = mcpServers
    .filter((e) => e.server.status === "untrusted")
    .map((e) => e.server);

  return h(Chat, {
    items,
    status,
    error,
    configured,
    permission,
    mode,
    version,
    sessionName,
    todos,
    currentModel,
    selectableModels,
    onSend: send,
    onCancel: cancel,
    onRespondPermission: respondPermission,
    onChangeMode: setPermissionMode,
    onSelectModel: selectModel,
    onSetDefaultModel: setDefaultModel,
    onClear: clearChat,
    onOpenSettings: openSettings,
    onOpenHistory: openHistory,
    onNewSession: handleNewSession,
    elicitation,
    onDismissElicitation: dismissElicitation,
    untrustedServers,
    // v1.2.1：A 方案——输入框上方显示"当前活动编辑器"指示器。
    // uiSettings 控制是否显示（设置页 D 方案 toggle）。
    workspaceActivity,
    showActiveEditorIndicator: uiSettings.showActiveEditorIndicator,
    lspServers,
  });
}

// Mount
const el = document.getElementById("app");
if (el) render(h(App, null), el);
