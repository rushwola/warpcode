/**
 * VscodeRuntimeHost — owns an AgentRuntime instance for a workspace and
 * bridges its events to/from the webview.
 *
 * The provider calls send() with messages from the webview; this host
 * invokes the corresponding runtime method. Runtime events are forwarded
 * to the webview as JSON-serializable messages.
 */

import { createRuntime, readSessionMetadata } from "../../../runtime/index.js";
import { log, error } from "../logger.js";
import type {
  AgentRuntime,
  OAuthHostServices,
  McpService,
  LspService,
  ProjectNavigationService,
} from "../../../runtime/index.js";
import type {
  PermissionPrompt,
  PermissionMode,
  RuntimeModelInfo,
  TodoItem,
  LlmUsage,
  LlmToolCallContent,
  LlmToolResultContent,
  LlmMessage,
  SessionMetadata,
  TurnStatus,
  McpServerView,
  McpElicitationRequest,
} from "../../../runtime/types.js";
import type { McpToolDescriptor, LspServerView } from "../../../runtime/index.js";
import type { ReferenceNavigationService } from "../../../runtime/index.js";
import type { UiSettings } from "../ui-settings.js";

/** UI 设置在消息中传输的格式（与 UiSettings 同形，这里单独定义是为了
    避免 circular import 或跨层依赖问题）。 */
export type UiSettingsPayload = UiSettings;

/** Messages sent from the runtime host to the webview. */
export type HostToWebviewMessage =
  | { type: "user_message"; text: string }
  | { type: "assistant_delta"; text: string }
  | { type: "assistant_done" }
  | {
      type: "tool_started";
      toolCallId: string;
      name: string;
      input: unknown;
      /** v1.0 MCP：MCP 工具的展示元数据（server 名、destructive 红框、readOnly）。 */
      mcp?: { server: string; normalizedName: string; destructive: boolean; readOnly: boolean };
      /** v1.0 MCP：MCP 工具执行进度（server 经 notifications/progress 回推）。 */
      progress?: unknown;
    }
  | {
      type: "tool_finished";
      toolCallId: string;
      name: string;
      isError: boolean;
      content: string;
      durationMs: number;
    }
  | { type: "todo_updated"; items: TodoItem[] }
  | {
      type: "permission_requested";
      requestId: string;
      prompt: PermissionPrompt;
    }
  | { type: "permission_resolved"; requestId: string; approved: boolean }
  | { type: "status"; status: TurnStatus }
  | { type: "usage"; usage: LlmUsage }
  | { type: "turn_complete"; turnCount: number; stopReason: string }
  /** v0.19：turn 被用户中断（Stop / 中断重发）后发出，UI 据此标记 streaming 结束 + Stopped 尾标。 */
  | { type: "turn_aborted"; reason: string }
  | { type: "error"; message: string }
  | { type: "mode_changed"; mode: PermissionMode }
  /**
   * v0.21：当前会话的模型变化。runtime 启动后下发一次当前模型，之后用户切换时下发。
   * webview 据此刷新 chat 头部模型选择器的选中态。
   */
  | { type: "model_changed"; model: RuntimeModelInfo }
  | { type: "runtime_ready" }
  | { type: "runtime_failed"; error: string }
  | { type: "config_saved" }
  | { type: "config_error"; message: string; hint?: string }
  /**
   * v0.21 配置状态快照：当前生效 model、provider 列表（含凭证状态）、
   * feature 开关、两个 jsonc 路径、是否已就绪。对 get_config_state 的响应。
   */
  | {
      type: "config_state";
      model: string;
      configured: boolean;
      providers: Array<{ id: string; name: string; baseURL: string; hasCredential: boolean; builtin: boolean; scope: "builtin" | "user" | "project"; keyless: boolean; orphan: boolean }>;
      /**
       * v0.21：可供 chat 头部模型选择器挑选的模型清单（catalog + jsonc 声明 + 当前默认）。
       * 运行时实际选中模型以 model_changed 消息为准，这里只提供下拉选项。
       */
      models: Array<{ ref: string; providerId: string; modelId: string; upstreamModelId: string; providerName: string; modelName?: string; hasCredential: boolean }>;
      features: { memory: boolean; todo: boolean; hooks: boolean; projectInstructions: boolean; webSearch: boolean; lsp: boolean; projectIndex: boolean; projectOverview: boolean; lspDiagnostics: boolean; references: boolean };
      /** v1.1.1：配置里声明的默认权限模式（permissions.defaultMode，未设置时内核回落 default）。 */
      permissionMode: PermissionMode;
      projectConfigPath: string;
      globalConfigPath: string;
      /**
       * loadConfig 失败时的错误信息（如 model 指向未定义的 provider）。这是配置"状态"错误，
       * 不是某次写操作失败；各 tab 自行决定展示方式。undefined 表示配置加载正常。
       */
      configError?: string;
    }
  /** 对 read_raw_config 的响应：某个 scope 的 jsonc 原文与路径。 */
  | { type: "raw_config"; scope: "project" | "global"; text: string; path: string }
  /** 对 validate_config 的响应：实时校验错误列表。 */
  | { type: "config_validation"; errors: Array<{ path: string; message: string }> }
  /** Webview 加载时由 host 下发一次，携带版本号、UI 设置、初始 mode 等元信息。
   *  mode 在 runtime 懒加载启动前就需要显示，因此由 host 同步从配置读出发送。
   *  workspaceActivity 是初始活动编辑器状态（用于活动指示器），runtime 启动后
   *  由 host 通过 workspace_activity 消息持续推送更新。 */
  | { type: "initial_state"; version: string; uiSettings: UiSettingsPayload; mode: PermissionMode; workspaceActivity: import("../../../runtime/types.js").WorkspaceActivity | null }
  /** 对 list_sessions 的响应，返回所有会话列表。 */
  | { type: "session_list"; sessions: SessionMetadata[] }
  /** 切换/新建会话成功，返回新会话 ID 和名称。 */
  | { type: "session_switched"; sessionId: string; name: string | null }
  /** 重命名当前会话成功（只在重命名的是当前会话时发）。 */
  | { type: "session_renamed"; name: string | null }
  /** 对 get_ui_settings 的响应，返回 UI 外观设置。 */
  | { type: "ui_settings_data"; settings: UiSettingsPayload }
  /** UI 设置保存成功。 */
  | { type: "ui_settings_saved" }
  /**
   * v1.0 MCP：server 列表快照（runtime 启动后下发一次，状态变化时增量下发）。
   * 每个条目带脱敏 server 视图 + 该 server 当前工具描述符。
   */
  | {
      type: "mcp_servers";
      servers: Array<{ server: McpServerView; tools: McpToolDescriptor[] }>;
    }
  /** v1.0 MCP：单个 server 状态变化（mcpServerStatus 桥接，tools 随附当前清单）。 */
  | {
      type: "mcp_server_status";
      server: McpServerView;
      tools: McpToolDescriptor[];
    }
  /** v1.0 MCP：server 工具清单变化（tools/list_changed）。 */
  | { type: "mcp_tools_changed"; serverId: string; tools: McpToolDescriptor[] }
  /** v1.0 MCP：server 发起 elicitation 表单请求（内联渲染在输入区上方）。 */
  | { type: "mcp_elicitation"; request: McpElicitationRequest }
  /** v1.0 MCP：授权流程启动（浏览器已打开），UI 给"完成授权"提示。 */
  | { type: "mcp_auth_started"; serverId: string; authUrl: string }
  /**
   * v1.1 LSP：server 列表快照（扩展激活、任一 server 状态变化时下发）。
   * 状态栏/面板据此渲染 ⏳/✓/✗ 与失败原因、installHint、progressTitle。
   */
  | { type: "lsp_servers"; servers: LspServerView[] }
  /**
   * v1.2.2 reference 列表快照（每次 add/remove/refresh 后下发）。
   *
   * ReferenceTab 渲染列表与状态徽标；UI 不感知 absDir 安全敏感路径。
   */
  | {
      type: "references_list";
      references: Array<{
        name: string;
        type: "local" | "git";
        displayPath: string;
        description: string | null;
        status: "ready" | "loading" | { kind: "error"; message: string } | { kind: "behind"; commits: number };
        origin?: { url: string; branch: string };
      }>;
    }
  /**
   * 宿主请求 webview 切换顶层视图（chat/settings/history/mcp）。
   * 用于原生 UI（LSP 状态栏 quick pick 的"Configure in settings…"）跳转到设置页。
   */
  | { type: "navigate"; target: "chat" | "settings" | "history"; tab?: "general" | "providers" | "credentials" | "mcp" | "lsp" | "features" | "config-file" }
  /**
   * v1.2.1 PR 7：find_file 查询结果（与 webview→host 的 find_file_search 配对）。
   * results 是空数组时表示没有命中（不是错误）。
   */
  | { type: "find_file_results"; requestId: string; results: Array<{ path: string; score: number }> }
  /**
   * v1.2.1：当前活动编辑器 + 最近打开文件（同步推送给 webview，用于活动指示器）。
   * 由 host 端 `tracker.current()` 触发；initial_state 也会携带一次初始值。
   * activeEditor=null 表示用户切到非文件 URI（recentFiles 仍保留）。
   */
  | { type: "workspace_activity"; activity: import("../../../runtime/types.js").WorkspaceActivity };

/** Messages sent from the webview to the runtime host. */
export type WebviewToHostMessage =
  | { type: "send_message"; text: string }
  | { type: "permission_response"; requestId: string; approved: boolean }
  | { type: "cancel" }
  | { type: "clear" }
  | { type: "set_mode"; mode: PermissionMode }
  /**
   * v0.21：切换当前会话模型。persist=true 时由 provider 先把 model 字段写入项目
   * jsonc（设为默认），再调 host.setModel 实时生效；persist=false 只切本会话，不写配置。
   */
  | { type: "set_model"; ref: string; persist?: boolean }
  | { type: "open_file"; path: string; line?: number }
  | { type: "show_terminal" }
  /** v0.21：请求配置状态快照（model/providers/features/路径/就绪标志）。 */
  | { type: "get_config_state" }
  /** v0.21：写入/更新一个 api_key 凭证（auth.json，0600）。 */
  | { type: "set_credential"; id: string; key: string }
  /** v0.21：删除一个凭证。 */
  | { type: "unset_credential"; id: string }
  /** v0.21：读取某个 scope 的 jsonc 原文。 */
  | { type: "read_raw_config"; scope: "project" | "global" }
  /** v0.21：整段写回某个 scope 的 jsonc（写前校验）。 */
  | { type: "write_raw_config"; scope: "project" | "global"; text: string }
  /** v0.21：字段级更新 jsonc（保留注释）。 */
  | { type: "update_config_field"; scope: "project" | "global"; path: string[]; value: unknown }
  /** v0.21：实时校验一段 jsonc 文本。 */
  | { type: "validate_config"; text: string }
  /** v0.21：生成最小配置模板。 */
  | { type: "init_config"; global: boolean; force: boolean }
  | { type: "list_sessions" }
  | { type: "resume_session"; sessionId: string }
  | { type: "new_session"; name?: string }
  | { type: "rename_session"; sessionId: string; name: string }
  | { type: "delete_session"; sessionId: string }
  | { type: "clear_sessions" }
  | { type: "get_ui_settings" }
  | { type: "save_ui_settings"; settings: Partial<UiSettingsPayload> }
  /** Webview 加载完成后主动发送，host 据此回发 initial_state。
   *  用请求-响应模式替代 host 主动推送，保证 Cmd+R 重载后也能拿到初始数据。 */
  | { type: "webview_ready" }
  // ── v1.0 MCP 管理面 ──
  /** 请求当前 MCP server 列表快照（面板打开时拉取）。 */
  | { type: "mcp_list" }
  | { type: "mcp_refresh" }
  | { type: "mcp_connect"; id: string }
  | { type: "mcp_disconnect"; id: string }
  | { type: "mcp_enable"; id: string }
  | { type: "mcp_disable"; id: string }
  | { type: "mcp_trust"; id: string; scope: "persist" | "session" }
  | { type: "mcp_deny"; id: string }
  | { type: "mcp_authenticate"; id: string }
  // ── v1.1 LSP 管理面 ──
  /** 请求当前 LSP server 列表快照（面板/状态栏打开时拉取）。 */
  | { type: "lsp_list" }
  /** 请求 host 弹出 LSP server quick pick（面板底部 LSP 指示器点击）。 */
  | { type: "show_lsp_status" }
  /** 请求 host 把文本写入剪贴板（安装命令复制按钮用）。 */
  | { type: "copy_text"; text: string }
  /** 应答一个 elicitation 表单（requestId 关联）。 */
  | {
      type: "mcp_elicitation_response";
      requestId: string | number;
      response:
        | { action: "accept"; values: Record<string, unknown> }
        | { action: "decline" }
        | { action: "cancel" };
    }
  /**
   * v1.2.1 PR 7：@ 提及补全查询。Webview 内输入 `@xxx` 时向宿主问 FileIndex。
   * 用 requestId 关联返回（与 permission_response / mcp_elicitation_response 同形态）。
   * 失败 / 越界文件应让 prompt 收到空数组（不抛错）。
   */
  | { type: "find_file_search"; requestId: string; query: string; limit?: number }
  // ── v1.2.2 reference 管理面 ──
  // 拉取当前已挂载 reference 列表（面板打开时拉取）。
  | { type: "references_list" }
  // 新增 reference：host 写入 warpcode.jsonc 并触发 attachReference。
  | {
      type: "references_add";
      payload: {
        name: string;
        type: "local" | "git";
        path?: string;
        url?: string;
        branch?: string;
        description?: string;
      };
    }
  // 移除 reference：host 从 warpcode.jsonc 删除并 detach。
  | { type: "references_remove"; name: string }
  // 立即刷新 reference（fetch + reset）；name 缺省 = 全部。
  | { type: "references_refresh"; name?: string };

export class VscodeRuntimeHost {
  private runtime: AgentRuntime | undefined;
  private starting: Promise<void> | undefined;
  /** Pending permission responses keyed by requestId; resolves when webview replies. */
  private pendingPermissions = new Map<
    string,
    (approved: boolean) => void
  >();
  /** Recent tool calls, keyed by toolCallId, so toolResult can find name/start time. */
  private recentToolCalls = new Map<
    string,
    { name: string; startedAt: number }
  >();
  /** 可选：要恢复的会话 ID。首次启动时用。 */
  private resumeSessionId: string | undefined;
  /** 可选：新会话的名称。首次启动时用。 */
  private newSessionName: string | undefined;
  /**
   * 可选：runtime 启动前用户在选择器里预选的模型/权限模式。
   *
   * 模型/权限切换不再急着拉起 runtime（否则用户只是挑个模型就会建会话、建终端）。
   * 这些预选值在首次 createRuntime 之后、attachEventListeners/seed 事件之前应用，
   * 这样 seed 出去的 model_changed/mode_changed 已经是用户选的值，不会闪一下默认值。
   * 仅对新会话生效；resume 以 session log 还原的状态为准。
   */
  private initialModelRef: string | undefined;
  private initialPermissionMode: PermissionMode | undefined;
  /**
   * v1.0 MCP：宿主注入的 OAuth 服务（VSCode 用 registerUriHandler 接回调、
   * env.openExternal 开浏览器）。进程级单例，跨 runtime 重建复用，在 createRuntime 时透传。
   */
  private readonly hostServices: OAuthHostServices | undefined;
  /**
   * v1.0 MCP：扩展级常驻服务。createRuntime 时透传，runtime 只 attach 自己的
   * ToolRegistry（不重连、不随 close 销毁）。由 provider 持有，跨本 host 实例复用。
   */
  private readonly mcpService: McpService | undefined;
  /**
   * v1.1 LSP：扩展级常驻服务。createRuntime 时透传，runtime 复用同一个 manager
   * 注册 `lsp` 工具与诊断回调（不随 close 销毁）。由 provider 持有，跨本 host 实例复用。
   */
  private readonly lspService: LspService | undefined;
  /**
   * v1.2 项目导航：扩展级常驻服务。createRuntime 时透传，runtime attach find_file /
   * project_overview / lsp_diagnostics 三个工具并共享索引/overview/诊断注入器
   * （不随 close 销毁）。由 provider 持有，跨本 host 实例复用。
   */
  private readonly projectNavigationService: ProjectNavigationService | undefined;
  /**
   * v1.2.2 reference 跨项目：扩展级常驻服务。同形态——扩展激活时构造，
   * createRuntime 透传；close 只 detach。ReferenceTab 通过 runtime-host 调用
   * addReference / removeReference / refreshReference / listReferences。
   */
  private readonly referenceNavigationService: ReferenceNavigationService | undefined;
  /**
   * v1.2.2 (PR-6 bugfix)：reference 状态订阅已迁到 provider.handleReferenceMessage，
   * 这里不再订阅，避免重复推送 + 内存泄漏。字段保留只为显示原本职责（在 dispose 里也不再调）。
   */
  private referenceChangeUnsub: (() => void) | null = null;
  /**
   * v1.0 MCP：待应答的 elicitation 表单，keyed by requestId。respond 回调由 runtime 持有，
   * 不能跨 postMessage 序列化；webview 提交时 host 按 requestId 找回并调用。
   */
  private readonly pendingElicitations = new Map<
    string | number,
    (response: unknown) => void
  >();

  constructor(
    private readonly cwd: string,
    private readonly postMessage: (msg: HostToWebviewMessage) => void,
    options?: {
      resumeSessionId?: string;
      sessionName?: string;
      initialModelRef?: string;
      initialPermissionMode?: PermissionMode;
      hostServices?: OAuthHostServices;
      mcpService?: McpService;
      lspService?: LspService;
      projectNavigationService?: ProjectNavigationService;
      referenceNavigationService?: ReferenceNavigationService;
    },
  ) {
    this.resumeSessionId = options?.resumeSessionId;
    this.newSessionName = options?.sessionName;
    this.hostServices = options?.hostServices;
    this.mcpService = options?.mcpService;
    this.lspService = options?.lspService;
    this.projectNavigationService = options?.projectNavigationService;
    this.referenceNavigationService = options?.referenceNavigationService;
    // resume 以历史记录为准，忽略预选值。
    if (!options?.resumeSessionId) {
      this.initialModelRef = options?.initialModelRef;
      this.initialPermissionMode = options?.initialPermissionMode;
    }
  }

  /**
   * Lazily create the runtime. The first call may fail if configuration is
   * missing; the host sends runtime_failed so the webview can show the setup
   * form.
   */
  async ensureStarted(): Promise<void> {
    if (this.runtime) return;
    if (this.starting) return this.starting;

    log("ensureStarted: creating runtime, cwd=", this.cwd, "resume=", this.resumeSessionId);
    this.starting = (async () => {
      try {
        this.runtime = await createRuntime({
          cwd: this.cwd,
          resumeSessionId: this.resumeSessionId,
          sessionName: this.newSessionName,
          // v1.0 MCP：注入 VSCode 的 OAuth 回调接收器（registerUriHandler）与浏览器打开器。
          hostServices: this.hostServices,
          // 复用扩展级常驻 MCP 服务：runtime attach 已连工具，不重连、不随 close 销毁。
          mcpService: this.mcpService,
          // 复用扩展级常驻 LSP 服务：runtime 用同一 manager 注册 lsp 工具与诊断回调。
          lspService: this.lspService,
          // v1.2：复用扩展级常驻项目导航服务（find_file 索引 / overview / 诊断注入器）。
          projectNavigationService: this.projectNavigationService,
          // v1.2.2 reference 常驻服务（features.references=false 时为 undefined）。
          referenceNavigationService: this.referenceNavigationService,
        });

        // v1.2.2 (PR-6 bugfix)：reference 状态订阅已统一到 provider.handleReferenceMessage
        // （provider 持有 service 引用并订阅 onChange）。此处不再重复订阅——否则
        // reference 状态变化时 webview 会收到两份 references_list 推送，且 host 销毁时
        // 释放不及时会内存泄漏。reference 状态变化不需要 runtime，所以不走 host 这层。
        // 应用启动前的预选模型/权限模式。必须在 attachEventListeners 之前：此时切换不会
        // 被转发成事件，随后的 seed 消息直接读回切换后的值，UI 不会先闪默认再被覆盖。
        if (this.initialModelRef) {
          this.runtime.setModel(this.initialModelRef, "user_command");
          this.initialModelRef = undefined;
        }
        if (this.initialPermissionMode) {
          this.runtime.setPermissionMode(this.initialPermissionMode, "user_command");
          this.initialPermissionMode = undefined;
        }
        this.attachEventListeners(this.runtime);
        // v1.0 MCP：runtime 就绪后立即下发一次 server 列表（面板可能已打开）。
        this.postMcpServers();
        log("runtime created, sending runtime_ready");
        this.postMessage({ type: "runtime_ready" });
        this.postMessage({ type: "mode_changed", mode: this.runtime.getPermissionMode() });
        // seed 一次当前模型（resume 后可能是会话里上次选的模型，而非 config 默认）。
        this.postMessage({ type: "model_changed", model: this.runtime.getCurrentModel() });

        // 读 metadata 拿会话名
        const sessionId = this.runtime.getSessionId();
        let sessionName: string | null = null;
        try {
          const meta = await readSessionMetadata(sessionId, { cwd: this.cwd });
          sessionName = meta?.name ?? null;
        } catch {
          // 读不到就算了，不影响使用
        }

        // 先发 session_switched（webview 会清空旧消息、切换视图），
        // 然后再灌历史消息——这样历史消息不会被清空掉。
        this.postMessage({
          type: "session_switched",
          sessionId,
          name: sessionName,
        });

        // 如果是恢复的会话，把历史消息同步到 webview
        if (this.resumeSessionId) {
          this.syncHistoryToWebview(this.runtime.getMessages());
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        error("runtime creation failed", err);
        this.postMessage({ type: "runtime_failed", error: message });
        throw err;
      } finally {
        this.starting = undefined;
      }
    })();

    return this.starting;
  }

  /**
   * v1.2.1 PR 5：扩展宿主调用，把当前活动编辑器 + 最近打开文件喂给 runtime。
   * await 都行——setter 是同步的，await 是为了将来可能的异步扩展（debounce / 节流）。
   *
   * 不抛错——activity 失败（如 runtime 尚未创建）让上层后续 onChange 再次喂入。
   */
  async setWorkspaceActivity(activity: import("../../../runtime/types.js").WorkspaceActivity): Promise<void> {
    await this.ensureStarted();
    if (!this.runtime) return;
    this.runtime.setWorkspaceActivity(activity);
    // v1.2.1：同步把状态推给 webview，让输入框上方的"活动编辑器"指示器实时更新。
    // activeEditor=null 也 push——webview 据此收起指示器（用户切到非文件 URI）。
    this.postMessage({ type: "workspace_activity", activity });
  }

  /**
   * Handle a message from the webview.
   */
  async send(message: WebviewToHostMessage): Promise<void> {
    switch (message.type) {
      case "send_message": {
        log("send_message:", message.text.slice(0, 50));
        await this.ensureStarted();
        if (!this.runtime) {
          this.postMessage({ type: "error", message: "Runtime failed to start." });
          return;
        }
        // Post user message echo BEFORE awaiting the turn, so the UI shows
        // the sent message immediately even if the model call is slow.
        this.postMessage({ type: "user_message", text: message.text });
        try {
          // v0.19 中断重发：若有 turn 在跑（running / waiting_permission / aborting），
          // 先中断并等其 settle（transcript 已修复），再发新消息。cancelTurn 幂等，
          // aborting 下直接 await 已有 settled。这样用户在运行中发消息 = "停下并听我说"，
          // 一个符合直觉的原子动作（design §5.2）。
          const status = this.runtime.getStatus();
          if (status !== "idle" && status !== "error") {
            await this.runtime.cancelTurn();
          }
          // runtime.sendUserMessage resolves when the turn completes; errors
          // are already emitted via the 'error' event.
          await this.runtime.sendUserMessage(message.text);
          log("send_message completed");
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          error("send_message threw:", err);
          this.postMessage({ type: "error", message: text });
        }
        return;
      }
      case "permission_response": {
        const resolver = this.pendingPermissions.get(message.requestId);
        if (resolver) {
          resolver(message.approved);
          this.pendingPermissions.delete(message.requestId);
        }
        this.postMessage({
          type: "permission_resolved",
          requestId: message.requestId,
          approved: message.approved,
        });
        return;
      }
      case "cancel": {
        // v0.19：中断当前 turn（Stop 按钮 / 中断重发）。cancelTurn 幂等，
        // 无运行中 turn 时返回 undefined；运行中则 abort 信号、修复 transcript、
        // 经 aborting 收敛回 idle 并发 turnAborted。
        if (this.runtime) {
          await this.runtime.cancelTurn();
        }
        return;
      }
      case "clear": {
        if (this.runtime) {
          this.runtime.clearHistory();
        }
        return;
      }
      case "set_mode": {
        if (this.runtime) {
          this.runtime.setPermissionMode(message.mode, "user_command");
        }
        return;
      }
      case "open_file": {
        // Handled by the provider (it has access to vscode.commands), not here.
        return;
      }
      case "mcp_list":
        // runtime 未启动时回空列表；面板引导用户先发消息/配置 model 以启动 runtime。
        this.postMcpServers();
        return;
      case "mcp_refresh":
        // runtime 已启动：重连所有 failed server，并立刻推一次最新快照。
        // runtime 未启动：仅重新下发配置兜底视图（由 provider 转发前处理，到这里通常已有 runtime）。
        if (this.runtime) {
          this.runtime.refreshMcpServers();
          this.postMcpServers();
        }
        return;
      case "mcp_connect":
        if (this.runtime) await this.runtime.connectMcpServer(message.id);
        return;
      case "mcp_disconnect":
        if (this.runtime) await this.runtime.disconnectMcpServer(message.id);
        return;
      case "mcp_enable":
        if (this.runtime) await this.runtime.enableMcpServer(message.id);
        return;
      case "mcp_disable":
        if (this.runtime) await this.runtime.disableMcpServer(message.id);
        return;
      case "mcp_trust":
        if (this.runtime) {
          await this.runtime.trustMcpServer(message.id, message.scope, true);
        }
        return;
      case "mcp_deny":
        if (this.runtime) await this.runtime.denyMcpServer(message.id);
        return;
      case "mcp_authenticate": {
        if (!this.runtime) return;
        try {
          const result = await this.runtime.authenticateMcpServer(message.id);
          if (result) {
            this.postMessage({
              type: "mcp_auth_started",
              serverId: message.id,
              authUrl: result.authUrl,
            });
          }
        } catch (err) {
          this.postMessage({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
      case "mcp_elicitation_response": {
        const respond = this.pendingElicitations.get(message.requestId);
        if (respond) {
          this.pendingElicitations.delete(message.requestId);
          respond(message.response);
        }
        return;
      }

      case "find_file_search": {
        // v1.2.1 PR 7：@ 提及补全。走 ProjectNavigationService.getIndexSearcher()，
        // 无索引（feature 关闭 / 还在构建）时返空数组。文件路径是 workspace 相对。
        const limit = message.limit ?? 10;
        const results = this.projectNavigationService
          ?.getIndexSearcher()
          ?.search(message.query, { limit })
          ?.results ?? [];
        this.postMessage({
          type: "find_file_results",
          requestId: message.requestId,
          results: results.map((r) => ({ path: r.path, score: r.score })),
        });
        return;
      }

      // ── v1.2.2 reference 管理面 ─────────────────────────────────
      // v1.2.2 (PR-6 bugfix)：references_* 消息已迁到 provider.handleReferenceMessage，
      // 这里不再 dispatch——reference 状态不依赖 runtime，把 dispatch 放在需要 model
      // 配置才能创建的 host 里会让"还没发过消息就改 reference 配置"的消息被 silently 丢。
    }
  }

  /** v1.2.2 (PR-6 bugfix deprecated)：保留方法体仅为不破坏测试 mock；线上无 caller。 */
  postReferences(): void {
    // 由 provider 统一推送（详见 VscodeWebviewProvider.postReferences）。
  }

  /**
   * 获取当前会话 ID。runtime 未启动时返回空字符串。
   */
  getSessionId(): string {
    return this.runtime?.getSessionId() ?? "";
  }

  /**
   * v0.21：切换当前会话模型（下一轮 turn 生效）。
   *
   * 只做运行时切换，不写配置——持久化（"设为默认"）由 provider 先写 jsonc 再调这里。
   * runtime 未启动时是空操作（选择器只在 runtime 就绪后可交互）。校验失败（未知 provider /
   * 缺凭证）由 runtime 抛 WarpcodeError，调用方（provider）负责转成 error 消息回传 webview。
   */
  setModel(ref: string, reason: "user_command" | "persisted" = "user_command"): void {
    this.runtime?.setModel(ref, reason);
  }

  /**
   * 切换当前会话权限模式。provider 在 runtime 已启动时调用；未启动时由 provider 记成
   * pending 预选值，不经过这里。
   */
  setMode(mode: PermissionMode, reason = "user_command"): void {
    this.runtime?.setPermissionMode(mode, reason);
  }

  /**
   * 把 runtime 中的历史消息同步到 webview。
   *
   * 用于恢复会话后把历史消息推送到前端，让用户看到之前的对话内容。
   * 按 user/assistant 分组，用已有的 user_message / assistant_delta 消息格式发送，
   * 这样 webview 侧的渲染逻辑完全复用，不需要新增消息类型。
   */
  /**
   * 把 runtime 里的历史消息同步到 webview。
   *
   * 按时间线顺序重建：text block → assistant_text，tool_call block → tool 项，
   * 并从后续的 tool_result block 里找到对应结果填充进去。
   */
  private syncHistoryToWebview(messages: LlmMessage[]): void {
    // 第一步：收集所有 tool_result，按 toolCallId 索引
    // tool_result 通常在 user 消息里（harness 把结果回灌成 user message），
    // 但也可能在其他 role 里，所以全部扫一遍。
    const toolResults = new Map<string, { content: string; isError: boolean }>();
    for (const msg of messages) {
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          toolResults.set(block.toolCallId, {
            content: block.content,
            isError: block.isError === true,
          });
        }
      }
    }

    // 第二步：按顺序生成 timeline
    for (const msg of messages) {
      if (msg.role === "user") {
        const text = this.extractText(msg);
        if (text) {
          this.postMessage({ type: "user_message", text });
        }
      } else if (msg.role === "assistant") {
        // 遍历 content blocks，按顺序输出
        let pendingText = "";
        const flushText = () => {
          if (pendingText) {
            this.postMessage({ type: "assistant_delta", text: pendingText });
            this.postMessage({ type: "assistant_done" });
            pendingText = "";
          }
        };

        for (const block of msg.content) {
          if (block.type === "text") {
            pendingText += block.text;
          } else if (block.type === "tool_call") {
            // 遇到 tool call → 先 flush 当前累积的文本
            flushText();
            // 然后发 tool 项（直接发 finished 状态，因为是历史消息）
            const result = toolResults.get(block.id);
            this.postMessage({
              type: "tool_started",
              toolCallId: block.id,
              name: block.name,
              input: block.input,
            });
            this.postMessage({
              type: "tool_finished",
              toolCallId: block.id,
              name: block.name,
              content: result?.content ?? "",
              isError: result?.isError ?? false,
              durationMs: 0,
            });
          }
        }
        flushText();
      }
      // tool 角色的消息已经在上面被当作结果索引了，这里不单独渲染
    }
  }

  /** 从 LlmMessage 里提取纯文本内容。 */
  private extractText(msg: LlmMessage): string {
    const blocks = msg.content;
    return blocks
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
  }

  dispose(): void {
    for (const resolver of this.pendingPermissions.values()) {
      resolver(false);
    }
    this.pendingPermissions.clear();
    // v1.0 MCP：取消所有未应答的 elicitation 表单（runtime 正在关闭）。
    for (const respond of this.pendingElicitations.values()) {
      respond({ action: "cancel" });
    }
    this.pendingElicitations.clear();
    // v1.2.2 (PR-6 bugfix)：reference 订阅已迁到 provider，这里无需释放。
    void this.runtime?.close();
    this.runtime = undefined;
  }

  /** v1.0 MCP：下发一次全量 server 列表快照（脱敏）。 */
  private postMcpServers(): void {
    if (!this.runtime) return;
    this.postMessage({
      type: "mcp_servers",
      servers: this.runtime.listMcpServers(),
    });
  }

  private attachEventListeners(runtime: AgentRuntime): void {
    runtime.events.on("textDelta", (text) => {
      log("textDelta", text.length, "chars");
      this.postMessage({ type: "assistant_delta", text });
    });

    runtime.events.on("toolCall", (call: LlmToolCallContent) => {
      this.recentToolCalls.set(call.id, {
        name: call.name,
        startedAt: Date.now(),
      });
      // v1.0 MCP：给 MCP 工具卡片附带 server badge / destructive 标记。
      // resolveMcpTool 按工具名反查，非 MCP 工具返回 null（不附带 mcp 字段）。
      const mcp = runtime.resolveMcpTool(call.name);
      this.postMessage({
        type: "tool_started",
        toolCallId: call.id,
        name: call.name,
        input: call.input,
        ...(mcp ? {
          mcp: {
            server: mcp.serverId,
            normalizedName: mcp.normalizedName,
            destructive: mcp.destructive,
            readOnly: mcp.readOnly,
          },
        } : {}),
      });
    });

    runtime.events.on("toolResult", (result: LlmToolResultContent) => {
      const content =
        typeof result.content === "string"
          ? result.content
          : JSON.stringify(result.content);
      // toolResult doesn't carry name/duration — look up the preceding
      // toolCall by id. Tool results from this runtime always follow a
      // toolCall with matching id, so we remember recent calls.
      const call = this.recentToolCalls.get(result.toolCallId);
      const name = call?.name ?? "tool";
      const startedAt = call?.startedAt ?? 0;
      const durationMs = startedAt ? Date.now() - startedAt : 0;
      this.recentToolCalls.delete(result.toolCallId);
      this.postMessage({
        type: "tool_finished",
        toolCallId: result.toolCallId,
        name,
        isError: Boolean(result.isError),
        content,
        durationMs,
      });
    });

    runtime.events.on("todoUpdated", (items) => {
      this.postMessage({ type: "todo_updated", items });
    });

    runtime.events.on("usage", (usage) => {
      this.postMessage({ type: "usage", usage });
    });

    runtime.events.on("turnComplete", (result) => {
      this.postMessage({
        type: "turn_complete",
        turnCount: result.turnCount,
        stopReason: result.stopReason,
      });
      this.postMessage({ type: "assistant_done" });
      // v0.19：status 不再从 turnComplete 推导，统一由 statusChanged 广播。
    });

    // v0.19：turn 被中断后标记 streaming 结束（与 turnComplete 一致），避免 UI 永远显示 typing。
    // statusChanged("idle") 已由 runtime 在 aborting -> idle 转换时广播。
    runtime.events.on("turnAborted", (payload) => {
      // v0.19：中断重发时若有待审批权限卡片，立即取消并消失（design §9-5）。
      // bridge 的 onAbort 已把 pending 审批结算为 rejected，这里只通知 UI 清卡。
      for (const requestId of this.pendingPermissions.keys()) {
        this.postMessage({ type: "permission_resolved", requestId, approved: false });
      }
      this.pendingPermissions.clear();
      this.postMessage({ type: "assistant_done" });
      this.postMessage({ type: "turn_aborted", reason: payload.reason });
    });

    runtime.events.on("error", (message: string) => {
      error("runtime error event:", message);
      this.postMessage({ type: "error", message });
      // v0.19：status 不再从 error 推导，统一由 statusChanged 广播。
    });

    runtime.events.on("permissionRequested", (request, response) => {
      const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      this.pendingPermissions.set(requestId, (approved: boolean) => {
        if (approved) response.approve();
        else response.deny();
      });
      this.postMessage({
        type: "permission_requested",
        requestId,
        prompt: request,
      });
      // v0.19：status 不再从 permissionRequested 推导，统一由 statusChanged 广播。
    });

    // v0.19：turn 状态机的权威 status 事件。runtime 是 status 的唯一真相源，
    // host 只转发；webview 不再从 toolCall/permissionRequested/turnComplete 自行推导。
    runtime.events.on("statusChanged", (status: TurnStatus) => {
      this.postMessage({ type: "status", status });
    });

    runtime.events.on("modeChanged", (mode) => {
      this.postMessage({ type: "mode_changed", mode });
    });

    // v0.21：会话模型切换（用户在选择器里选了另一个模型，或"设为默认"持久化）。
    runtime.events.on("modelChanged", (model) => {
      this.postMessage({ type: "model_changed", model });
    });

    // ── v1.0 MCP 事件桥接 ──
    // server 状态变化：下发脱敏 server 视图 + 当前工具清单，webview 增量刷新面板。
    runtime.events.on("mcpServerStatus", () => {
      this.postMcpServers();
    });
    runtime.events.on("mcpToolsDiscovered", (serverId) => {
      // 状态变化已会触发一次全量下发；这里单独通知 tools 变化（list_changed），
      // 让面板在 server 仍 connected 时也能刷新工具数。
      const all = runtime.listMcpServers();
      const match = all.find((e) => e.server.id === serverId);
      if (match) {
        this.postMessage({ type: "mcp_tools_changed", serverId, tools: match.tools });
      }
    });

    // v1.2.2：reference 列表变化时推 webview 刷新（add/remove/refresh 后）。
    runtime.events.on("referencesChanged", () => {
      this.postReferences();
    });
    runtime.events.on("mcpElicitationRequested", (request, respond) => {
      // respond 是不可序列化的回调，留在 host 侧等 webview 回传 requestId。
      this.pendingElicitations.set(request.requestId, respond);
      this.postMessage({ type: "mcp_elicitation", request });
    });
    runtime.events.on("mcpError", (serverId, message) => {
      error(`[mcp] ${serverId}: ${message}`);
    });

    // ── v1.1 LSP 事件桥接 ──
    // 常驻 LspService 已在 provider 侧直接订阅并广播 lsp_servers；这里再桥一次以覆盖
    // runtime 自建服务（CLI 等）以及服务尚未注入的兜底。状态变化时下推全量快照。
    runtime.events.on("lspServerStatus", () => {
      if (!this.lspService) return;
      this.postMessage({ type: "lsp_servers", servers: this.lspService.list() });
    });

    // 第一条用户消息自动命名会话后，runtime 发 sessionRenamed；桥接成已有的
    // session_renamed 消息，webview 据此刷新 chat 顶部标题（手动重命名也走同一消息）。
    runtime.events.on("sessionRenamed", (name) => {
      this.postMessage({ type: "session_renamed", name });
    });

    // v0.19：status 唯一真相源是 runtime 的 statusChanged。初始化时用当前状态 seed
    // 一次（runtime 启动为 idle，尚未发过 statusChanged）；后续变迁全靠 statusChanged。
    this.postMessage({ type: "status", status: runtime.getStatus() });

    // seed 一次当前 todos：恢复会话时若上一轮有未完成任务，面板应在历史灌人前就就绪，
    // 而不是等下一次 update_todo。空数组时 TodoPanel 自行隐藏，发送无副作用。
    this.postMessage({ type: "todo_updated", items: runtime.getTodos() });
  }
}
