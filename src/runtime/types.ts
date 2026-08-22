/**
 * Agent Runtime 对外契约层类型定义。
 *
 * 本文件定义交互入口（CLI/Web/TUI/IDE）和 harness 内核之间的唯一接口。
 * 所有入口只依赖这些类型和 AgentRuntime 类，不直接 import 任何内部模块。
 */

import type {
  LlmToolCallContent,
  LlmToolResultContent,
  LlmUsage,
  LlmMessage,
  LlmContentBlock,
} from "../llm/provider.js";
import type { PrepareForInferenceResult } from "../working-memory/context.js";
import type { TodoItem } from "../working-memory/todo/types.js";
import type { PermissionMode, PermissionPrompt } from "../permissions/types.js";
import type { LoadedProjectInstructions } from "../memory/instructions/types.js";
import type { AgentStopReason } from "../agent/run-agent.js";
import type { HookExecutionResult } from "../hooks/types.js";
import type { MemoryEntry, LoadedMemory } from "../memory/episodic/types.js";
import type { SessionMetadata } from "../persistence/session-metadata.js";
import type { SessionLogEvent } from "../persistence/session-log.js";
import type { TurnStatus, TurnOutcome } from "./turn-controller.js";
import type { ResolvedModel } from "../config/types.js";
import type { McpServerHandle, McpToolDescriptor } from "../mcp/types.js";

/**
 * v1.0 MCP：elicitation/create 表单字段（已由内核规范化）。
 *
 * UI 只需渲染这几种类型：string/number/boolean/enum/json；嵌套对象已降级为 json 文本。
 */
export type McpElicitationFieldType = "string" | "number" | "boolean" | "enum" | "json";

export type McpElicitationField = {
  name: string;
  type: McpElicitationFieldType;
  label: string;
  description?: string;
  required: boolean;
  enumValues?: string[];
  default?: unknown;
};

/**
 * v1.0 MCP：elicitation/create 表单请求（server → client 反向请求）。
 *
 * UI 层收到 mcpElicitationRequested 后渲染表单，用户提交/取消时调用 respond 回传结果。
 * fields 只支持 string/number/boolean/enum/json，嵌套对象已在下发前降级为 JSON 文本。
 */
export type McpElicitationRequest = {
  /** 本次请求的标识，respond 时回传。 */
  requestId: string | number;
  serverId: string;
  title: string;
  message?: string;
  fields: McpElicitationField[];
};

/** v1.0 MCP：OAuth 授权所需信息（needs-auth 状态时发出）。 */
export type McpAuthRequired = {
  serverId: string;
  reason: string;
  /** 已生成的授权 URL（Step 15 接入 PKCE flow 后才有；占位期间为空）。 */
  authUrl?: string;
  /**
   * true：该 server 走 OAuth（显式配置或 401 带 Bearer challenge），UI 应展示
   * "Authenticate" 按钮触发 PKCE；false/缺省：纯静态头 401，应提示用户检查
   * headers/Authorization 配置（没有可发现的授权服务器）。
   */
  oauth?: boolean;
};

/**
 * v1.0 MCP：一个 server 的可序列化、已脱敏视图，供 VSCode/CLI 面板展示。
 *
 * 刻意不直接下发 McpServerHandle.config —— 其中 stdio `env` 与 http `headers`
 * 可能含密钥（Authorization、API token），跨 webview 消息边界前必须剥离，
 * 只保留展示用的非敏感字段（command/url、source、oauth 是否启用、工具数）。
 */
export type McpServerView = {
  id: string;
  /** 规范化后的工具前缀名（mcp__<normalized>）。 */
  normalizedName: string;
  transport: "stdio" | "http";
  status: import("../mcp/types.js").McpServerStatus;
  /** stdio: command；http: url。 */
  endpoint: string;
  /** 配置来源（global-jsonc 预信任；project-jsonc / mcp-json 需审批）。 */
  source: string;
  /** 当前已投影的工具数（仅 connected 时有意义）。 */
  toolCount: number;
  /** 是否启用了 OAuth（仅 http）。 */
  oauth: boolean;
  /** failed/needs-auth 的人类可读原因。 */
  error?: string;
  /** disabled/denied 的归类原因。 */
  reason?: "manual" | "denied";
};

/**
 * 当前会话所用模型的可序列化快照，供 modelChanged 事件和 UI 展示使用。
 *
 * 与内核的 ResolvedModel 区别：不含 LlmProvider 实例（不可序列化、UI 不需要），
 * 额外带一个 canonical "provider/model" 引用字符串，方便 UI 选中态判断和回传。
 */
export type RuntimeModelInfo = {
  /** 规范引用 "providerId/modelId"（modelId 可能含 "/"）。 */
  ref: string;
  providerId: string;
  /** jsonc 里写的模型别名；也是 ref 中 `/` 之后的部分。 */
  modelId: string;
  /** 真正发给上游 API 的模型 ID（可能经 ModelConfig.id 映射）。 */
  upstreamModelId: string;
};

// Re-export 事件系统共享的数据类型，供 entrypoints 层使用。
// entrypoints/ 只应该依赖 runtime/，不直接 import agent/llm/permissions 等核心模块。
export type {
  LlmToolCallContent,
  LlmToolResultContent,
  LlmUsage,
  LlmMessage,
  LlmContentBlock,
  PrepareForInferenceResult,
  TodoItem,
  PermissionPrompt,
  PermissionMode,
  AgentStopReason,
  HookExecutionResult,
  MemoryEntry,
  LoadedProjectInstructions,
  LoadedMemory,
  SessionMetadata,
  SessionLogEvent,
  TurnStatus,
  TurnOutcome,
};

/**
 * Runtime 对外公开的事件 map。
 *
 * 使用 discriminated 事件名 + 元组参数，配合 TypedEventEmitter 实现类型安全的事件订阅。
 * 所有事件都是"内核通知外部"的单向通知，外部通过事件参数获取数据、通过句柄应答。
 *
 * extends Record<string, unknown[]> 是为了满足 TypedEventEmitter 的泛型约束。
 */
export interface RuntimeEvents extends Record<string, unknown[]> {
  /** 模型流式输出文本增量（用于实时展示回复） */
  textDelta: [text: string];

  /** 模型请求了一个工具调用（展示工具名和参数） */
  toolCall: [toolCall: LlmToolCallContent];

  /** 工具执行完成（展示成功/失败和输出） */
  toolResult: [toolResult: LlmToolResultContent];

  /** 一次模型请求完成后的 token 用量统计 */
  usage: [usage: LlmUsage];

  /**
   * 上下文被裁剪（早期消息被丢弃以适应 context window）。
   * result.wasTrimmed 为 true 时才需要提示用户。
   */
  contextTrimmed: [result: PrepareForInferenceResult];

  /** Todo 状态更新（模型调用 update_todo 后触发） */
  todoUpdated: [items: TodoItem[]];

  /** v0.12：write_memory 成功提交后触发，UI 层可展示保存路径。 */
  memoryWritten: [entry: import("../memory/episodic/types.js").MemoryEntry];

  /**
   * 需要用户确认权限。
   * - request 包含提示信息（toolName/message/diff/command 等）
   * - response 提供 approve()/deny() 句柄，UI 层根据用户选择调用
   *
   * 这是 runtime 和 UI 之间解耦权限流程的关键：runtime 不关心
   * 是用 readline 询问、模态框、还是自动批准——UI 层决定交互方式。
   */
  permissionRequested: [
    request: PermissionPrompt,
    response: { approve(): void; deny(): void },
  ];

  /**
   * 一条用户消息处理完成（agent 回答完毕或达到 max turns/出错）。
   * 此时 runtime 已准备好接收下一条用户输入。
   */
  turnComplete: [
    result: { stopReason: AgentStopReason; turnCount: number; providerError?: string },
  ];

  /**
   * v0.19：turn 进入 running 时发出。turnId 也写入 session log，
   * 用于 replay/审计时定位某次 turn 的边界。
   */
  turnStarted: [payload: { turnId: string }];

  /**
   * v0.19：turn 被用户中断（Stop 按钮或中断重发）后，aborting 收敛回 idle 时发出。
   * 此时 transcript 已修复、session log 已写完。usage 携带中断那一轮已消耗的累计用量。
   */
  turnAborted: [
    payload: { turnId: string; reason: string; usage?: LlmUsage },
  ];

  /**
   * v0.19：turn 状态机发生状态迁移时发出，是 status 的唯一真相源。
   *
   * UI 层（VSCode webview / CLI / TUI）只订阅此事件渲染状态栏，
   * 不再从 toolCall/permissionRequested/turnComplete 自行推导 status
   * （偿还 v0.18 遗留的"status 逻辑在 host 与 shared adapter 重复"技术债）。
   */
  statusChanged: [status: TurnStatus];

  /** provider 错误（模型服务返回错误、网络问题等）。在 turnComplete 之前触发。 */
  error: [message: string];

  /** v0.13：技能加载成功，事件名是加载结果。 */
  skillLoaded: [name: string];

  /** v0.13：技能卸载（当前活跃技能变为无）。 */
  skillUnloaded: [];

  /** v0.14：单个 Hook 执行完成；用于 CLI/TUI 观察，不参与内核控制流。 */
  hookExecuted: [result: HookExecutionResult];

  /**
   * v0.16.1：权限模式切换（进入/退出 Plan Mode）。
   *
   * 触发来源包括 /plan、/normal 斜杠命令、enter_plan_mode/exit_plan_mode 工具。
   * UI 层据此更新状态栏指示器；reason 标记来源（user_command / tool_call / plan_approved）。
   */
  modeChanged: [mode: PermissionMode, previous: PermissionMode, reason: string];

  /**
   * 会话名称变更。
   *
   * 触发来源：第一条用户消息时的自动命名（取前 20 字符）。手动重命名当前会话
   * 也可复用此事件。UI 据此更新顶部标题；历史列表重新读盘时也会拿到一致的名字。
   */
  sessionRenamed: [name: string | null];

  /**
   * v0.21：当前会话的模型被切换。
   *
   * 触发来源：用户在 chat 头部模型选择器里选了另一个模型（或"设为默认"持久化）。
   * 与 config 的默认模型不同：这是会话级、运行时可变的选择，下一条消息生效，
   * 不写配置（除非 persist=true）。UI 据此刷新选择器选中态；reason 标记来源
   * （user_command / resumed / persisted），便于区分首次恢复与用户主动切换。
   */
  modelChanged: [
    model: RuntimeModelInfo,
    previous: RuntimeModelInfo | null,
    reason: string,
  ];

  // ── v1.0 MCP 事件 ──────────────────────────────────────────────
  /**
   * MCP server 状态变化（connecting/connected/failed/needs-auth/disabled/denied/untrusted）。
   * UI 据此渲染 server 列表徽标和信任卡片。
   */
  mcpServerStatus: [handle: McpServerHandle];

  /** MCP server 完成工具发现（或 tools/list_changed 增量更新）。 */
  mcpToolsDiscovered: [serverId: string, tools: McpToolDescriptor[]];

  /** MCP 工具执行进度（server 经 notifications/progress 回推）。 */
  mcpToolProgress: [serverId: string, toolName: string, data: unknown];

  /** MCP 连接/调用错误（不致命，单 server 隔离）。 */
  mcpError: [serverId: string, message: string];

  /** MCP server 需要 OAuth 授权（needs-auth 状态）；UI 弹授权入口。 */
  mcpAuthRequired: [auth: McpAuthRequired];

  /**
   * server 请求 elicitation 表单；UI 渲染后调用 respond 回传
   * （{action:"accept", content} / {action:"decline"} / {action:"cancel"}）。
   */
  mcpElicitationRequested: [
    request: McpElicitationRequest,
    respond: (response: unknown) => void,
  ];

  // ── v1.1 LSP 事件 ──────────────────────────────────────────────
  /**
   * 某个 language server 的状态变化（starting/ready/error）。
   * UI 据此渲染状态栏 chip 和设置页徽标；error 视图带 installHint。
   */
  lspServerStatus: [view: import("../lsp/types.js").LspServerView];

  // ── v1.2.2 reference 事件 ──────────────────────────────────────────────
  /**
   * reference 列表快照变化（add/remove/refresh 后）。
   *
   * 与 lspServerStatus 同形态：snapshot push 而不是 delta；reference 数量小、整体性强、
   * 刷新频次低（手动触发 + 5 分钟定时），snapshot 更简单。
   *
   * payload 是 ReferenceState[]（脱敏视图，不含 absDir 安全敏感路径），由 VSCode
   * webview provider 透传到 ReferenceTab。
   */
  referencesChanged: [states: import("../references/types.js").ReferenceState[]];
}

/**
 * v1.2.1：编辑器活动上下文（VSCode 入口专属）。
 *
 * 用途：让 agent 知道用户此刻在看哪个文件、最近打开过哪些。CLI/TUI 入口不构造
 * 这个对象，runtime 自然降级为不注入。
 *
 * 注意：这是一个**接口**而不是 runtime event——agent-runtime 通过 `setWorkspaceActivity`
 * 私有 setter 接收，assembler 在每轮模型调用前读取。理由：避免每次用户切文件都向
 * typed-emitter 广播，对内核来说只是个观察信号而非通知事件。
 */
export type WorkspaceActivityEntry = {
  /** workspace 相对路径（与 file_index / grep 输出路径一致）。 */
  path: string;
  /** 打开时刻的 epoch ms——assembler 渲染"X 分钟前"等相对时间。 */
  openedAt: number;
};

export type WorkspaceActivity = {
  /** 当前活动编辑器（用户在看的文件）。用户切到非文件 URI 时为 null。 */
  activeEditor: {
    path: string;
    languageId: string;
    line: number;
    column: number;
  } | null;
  /** 最近打开过的文件（LRU 10 容量，最近在前）。 */
  recentFiles: WorkspaceActivityEntry[];
};

/**
 * createRuntime 工厂的配置选项。
 */
export type CreateRuntimeOptions = {
  /** 工作区根目录（默认 process.cwd()） */
  cwd?: string;
  /** 新会话名称（可选） */
  sessionName?: string;
  /** 恢复已有会话的 ID（指定此参数时走 resume 流程） */
  resumeSessionId?: string;
  /**
   * v1.0 MCP：宿主注入的服务。
   *
   * OAuth 回调接收器（VSCode 用 registerUriHandler，缺省用本地 loopback HTTP）和
   * 外部浏览器打开器（VSCode 用 env.openExternal，缺省用系统命令）。CLI 可不传。
   * 内核 mcp/oauth/ 不 import vscode，入口层在此注入实现。
   */
  hostServices?: import("../mcp/oauth/host-services.js").OAuthHostServices;
  /**
   * v1.0 MCP 常驻服务（VSCode 宿主在激活时创建并 start()）。传入后 createRuntime 复用它
   * （不重连、不随 close 销毁），只 attach 自己的 ToolRegistry。不传则 bootstrap 自建
   * 一个（CLI 交互路径，本 runtime 拥有、close 时销毁）。
   */
  mcpService?: import("./mcp-service.js").McpService;
  /**
   * v1.1 LSP 常驻服务（VSCode 宿主在激活时创建）。传入后 createRuntime 复用其 manager
   * （不随 close 销毁）；不传（CLI 交互路径）则在 features.lsp 启用时自建一个、
   * 本 runtime 拥有、close 时销毁。
   */
  lspService?: import("./lsp.js").LspService;
  /**
   * v1.2 项目导航常驻服务（VSCode 宿主在激活时创建）。传入后 createRuntime 复用其
   * find_file 索引 / project_overview / workspace 诊断注入器（不随 close 销毁）；
   * 不传（CLI 交互路径）则在任一相关 feature 开启时自建一个、本 runtime 拥有、
   * close 时销毁。
   */
  projectNavigationService?: import("./project-navigation.js").ProjectNavigationService;
  /**
   * v1.2.2：跨项目 reference 常驻服务（find_file 多根 + LSP multi-root + permission gate）。
   * 与 projectNavigationService 同形态——宿主激活时构造、createRuntime 透传、close 时
   * detach（不自销）。features.references=false 时宿主不构造，传 undefined；CLI 也不传。
   */
  referenceNavigationService?: import("./reference-navigation.js").ReferenceNavigationService;
};

/**
 * 会话准备结果（内部类型，从 session/manager 透传）。
 * 不对外暴露，仅在 createRuntime 和 AgentRuntime 构造函数之间传递。
 */
export interface SessionPreparationResult {
  runningSession: import("../session/running-session.js").RunningSession;
  initialMessages: LlmMessage[];
  /** v0.16.1：resume 时恢复的权限模式（无模式切换事件时为 undefined）。 */
  restoredMode?: PermissionMode;
  /**
   * v0.21：resume 时从 session log 最后一条 model_switched 恢复的模型。
   *
   * * 无切换记录时为 undefined，runtime 沿用 config.model（deps.mainModel）。
   * * 若记录的 ref 已无法解析（provider 被删/凭证被撤），manager 回退到 undefined
   *   而不是让整个 resume 失败——会话仍能打开，只是用当前默认模型继续。
   */
  restoredModel?: ResolvedModel;
}
