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
export type { CreateRuntimeOptions, RuntimeEvents } from "./types.js";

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
  const deps = await createAppDependencies(options.cwd);
  const sessionResult = options.resumeSessionId
    ? await prepareResumeSession(options.resumeSessionId, deps, options.cwd)
    : await prepareNewSession(options.sessionName, deps, options.cwd);
  return new AgentRuntime(deps, sessionResult);
}

// Re-export 核心类和类型
export { AgentRuntime } from "./agent-runtime.js";
export { TypedEventEmitter } from "./typed-emitter.js";
