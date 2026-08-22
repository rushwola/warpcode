/**
 * Agent Runtime 对外契约层。
 *
 * 这是交互入口（CLI/Web/TUI/IDE）与 harness 内核之间的唯一接口。
 * 入口只需要调用 createRuntime() 创建实例，订阅事件，调用 sendUserMessage()。
 *
 * 典型用法：
 * ```
 * const runtime = await createRuntime({ cwd: "/my/project" });
 * runtime.events.on("textDelta", (t) => process.stdout.write(t));
 * runtime.events.on("permissionRequested", (req, res) => { ... });
 * await runtime.sendUserMessage("帮我加个工具函数");
 * ```
 */

import { createAppDependencies } from "./bootstrap.js";
import {
  prepareNewSession,
  prepareResumeSession,
} from "../session/manager.js";
import { AgentRuntime } from "./agent-runtime.js";
import type { CreateRuntimeOptions } from "./types.js";
export type {
  CreateRuntimeOptions,
  RuntimeEvents,
  RuntimeModelInfo,
  TurnStatus,
  TurnOutcome,
  McpServerView,
  McpElicitationField,
  McpElicitationFieldType,
  McpElicitationRequest,
  McpAuthRequired,
} from "./types.js";

// v1.0 MCP：宿主注入 OAuth 回调/浏览器打开器所需的接口与错误类型。
// 内核 src/mcp/oauth/ 不得被入口层直接 import；这里经 runtime barrel 透出，
// 供 VSCode（registerUriHandler）等宿主实现 OAuthCallbackReceiver。
export type {
  OAuthCallbackReceiver,
  CallbackListener,
} from "../mcp/oauth/callback-receiver.js";
export type { BrowserOpener, OAuthHostServices } from "../mcp/oauth/host-services.js";
export { McpError } from "../mcp/errors.js";
export type { McpErrorKind } from "../mcp/errors.js";
export type {
  McpServerHandle,
  McpServerStatus,
  McpToolDescriptor,
  McpResourceDescriptor,
  McpToolAnnotations,
} from "../mcp/types.js";

/**
 * 创建一个 AgentRuntime 实例。
 *
 * 内部完成 bootstrap（加载 env/创建 provider/注册工具/加载项目指令/构建 system prompt），
 * 然后根据 options 创建新会话或恢复已有会话。
 *
 * @param options - 配置（cwd/sessionName/resumeSessionId）
 * @returns 可直接使用的 AgentRuntime 实例
 */
export async function createRuntime(
  options: CreateRuntimeOptions = {},
): Promise<AgentRuntime> {
  // CLI/TUI 不传入 cwd 时，fallback 到 process.cwd()——这在命令行场景是正确的。
  // VSCode 扩展必须显式传入 workspace root（见 VscodeRuntimeHost）。
  const cwd = options.cwd ?? process.cwd();
  // VSCode 传入常驻 MCP 服务：取其内核 registry 给 bootstrap 复用（不重连、不随 close 销毁）。
  const sharedMcp = options.mcpService?.getInternalRegistry();
  // VSCode 传入常驻 LSP 服务：直接把稳定 service 句柄交给 bootstrap（attach 模型，
  // service 实现 LspController；reloadFromConfig 切换内部 manager 但 service 不变）。
  const sharedLspService = options.lspService;
  // VSCode 传入常驻项目导航服务（v1.2）：find_file 索引 / overview / 诊断注入器跨 runtime
  // 复用，reloadFromConfig 按三个 feature 开关热切换，bootstrap 只 attach 不销毁。
  const sharedProjectNavigationService = options.projectNavigationService;
  const sharedReferenceNavigationService = options.referenceNavigationService;
  const deps = await createAppDependencies(
    cwd,
    options.hostServices,
    sharedMcp,
    sharedLspService,
    sharedProjectNavigationService,
    sharedReferenceNavigationService,
  );
  const sessionResult = options.resumeSessionId
    ? await prepareResumeSession(options.resumeSessionId, deps, cwd)
    : await prepareNewSession(options.sessionName, deps, cwd);
  return new AgentRuntime(deps, sessionResult);
}

// Re-export 核心类和类型
export { AgentRuntime } from "./agent-runtime.js";
export { TypedEventEmitter } from "./typed-emitter.js";

// v0.19 Turn 生命周期：TurnController 供内核/tests 用，TurnStatus/TurnOutcome/RuntimeBusyError
// 供入口层订阅 statusChanged / 区分 turn 忙错误。入口层不直接构造 TurnController。
export { TurnController, TurnAbortedError } from "./turn-controller.js";
export { RuntimeBusyError } from "./errors.js";

// 会话管理 API（list/read/rename/delete/clear/readEvents）
export {
  listSessions,
  readSessionMetadata,
  renameSession,
  deleteSession,
  clearAllSessions,
  readSessionEvents,
  getLastSession,
} from "./sessions.js";
export type { SessionMetadata, SessionLogEvent } from "./sessions.js";

// 启动自检需要的基础能力（CLI preflight/doctor 用；v0.21 起配置自检走 getEffectiveConfig）
export { getShellProvider, setShellProvider } from "../shell/shell-provider-factory.js";
export type { ShellProvider, ShellType } from "../shell/shell-provider.js";

// v0.21 配置管理 facade（入口层唯一合法的配置读写路径；写方法只落盘不热重载）
export {
  initConfigTemplate,
  getEffectiveConfig,
  setCredential,
  unsetCredential,
  listProviders,
  listSelectableModels,
  validateConfigText,
  updateConfigField,
  readConfigText,
  readRawModel,
  writeConfigText,
  isModelConfigured,
  globalConfigPath,
  projectConfigPath,
} from "./config.js";
export type {
  ResolvedConfig,
  ResolvedProviderConfig,
  ResolvedModel,
  ProviderStatus,
  SelectableModel,
  ConfigValidationError,
  FeaturesConfig,
  RuntimeConfig,
  WebSearchConfig,
  LspConfig,
  LspServerConfig,
  ResolvedLspConfig,
  ResolvedLspServerConfig,
  ReferenceConfig,
  LocalReferenceConfig,
  GitReferenceConfig,
  ResolvedReference,
} from "./config.js";
export { BUILTIN_LSP_SERVER_IDS } from "./config.js";

// LLM 消息工具函数（TUI history-loader 等用）和类型
export { getMessageText, getToolCalls } from "../llm/provider.js";
export type { LlmContentBlock } from "../llm/provider.js";

// v1.0 MCP 管理面 facade（CLI/VSCode 唯一合法的 MCP 访问路径；写方法只落盘不热重载）
export {
  listMcpServerConfigs,
  addMcpServer,
  removeMcpServer,
  setMcpServerEnabled,
  trustMcpServer,
  untrustMcpServer,
  openMcpController,
  listMcpServers,
  isMcpConnected,
  connectMcpServer,
  disconnectMcpServer,
  reconnectMcpServer,
  triggerMcpAuth,
  callMcpTool,
  listMcpResources,
  listMcpTools,
} from "./mcp.js";
export type {
  McpServerSummary,
  McpController,
  McpServerConfig,
} from "./mcp.js";

// v1.0 MCP 常驻服务（VSCode 激活即连接，跨 runtime/会话复用；无需 model）。
export { createMcpService } from "./mcp-service.js";
export type { McpService, McpServersSnapshot } from "./mcp-service.js";

// v1.1 LSP 常驻服务（VSCode 激活即建 manager，按文件懒启动 language server；无需 model）。
export { createLspService } from "./lsp.js";
export type { LspService } from "./lsp.js";
export type { LspServerView, LspServerStatus } from "../lsp/types.js";

// v1.2 项目导航常驻服务（VSCode 激活即建 find_file 索引 + project_overview + 诊断注入器，
// 跨 runtime 复用；设置页写回后宿主调 reloadFromConfig 热切换三个 feature 开关）。
export { createProjectNavigationService } from "./project-navigation.js";
export type {
  ProjectNavigationService,
  ProjectNavigationAttachment,
} from "./project-navigation.js";

// v1.2.2 reference 跨项目常驻服务（VSCode 激活即建，跨 runtime 复用；features.references
// 关闭时仍可复用但无 reference 挂载）。设置页加/删/refresh 通过 runtime-host 转发到 service。
export { createReferenceNavigationService } from "./reference-navigation.js";
export type {
  ReferenceNavigationService,
  ReferenceNavigationAttachment,
} from "./reference-navigation.js";

// v1.2.1 grep 引擎抽象（ripgrep 系统 / @vscode/ripgrep / 纯 JS 流式 fallback）。
// 入口层不应直接 require 内核——本 re-export 是 grep 工具对外的窄接口。
export { pickGrepEngine } from "../tools/grep-engine.js";
export type {
  GrepEngine,
  GrepEngineName,
  GrepRunParams,
  GrepRunResult,
  RawMatch,
} from "../tools/grep-engine.js";

// v1.2.1：编辑器活动上下文（VSCode 入口专属）。CLI/TUI 入口不构造 runtime 字段，
// 自然降级为不注入 <workspace_activity> 段。
export type { WorkspaceActivity, WorkspaceActivityEntry } from "./types.js";
