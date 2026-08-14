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
} from "./types.js";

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
  const deps = await createAppDependencies(cwd);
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
} from "./config.js";

// LLM 消息工具函数（TUI history-loader 等用）和类型
export { getMessageText, getToolCalls } from "../llm/provider.js";
export type { LlmContentBlock } from "../llm/provider.js";
