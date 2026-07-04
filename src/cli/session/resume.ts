/**
 * 恢复会话的 CLI 层处理。
 *
 * 职责：
 * - 调用 Agent 层准备恢复数据（读历史、打开 session log）
 * - 调用通用 REPL 启动会话
 *
 * 为什么独立成文件：
 * 1. ✅ 同领域内聚：list/replay/new/resume 都是 session 子命令，组织方式应该一致
 * 2. ✅ 单一职责：main.ts 只做分发，不做具体执行逻辑
 * 3. ✅ 可扩展：未来 resume 要加 --force / --read-only 等选项时，只改这个文件
 */

import type { AppDependencies } from "../../agent/bootstrap.js";
import { runRepl } from "../repl.js";
import { prepareResumeSession } from "../../agent/session/manager.js";

/**
 * 恢复指定会话并启动 REPL。
 *
 * @param sessionId - 要恢复的会话 ID
 * @param deps - 应用依赖
 * @param cwd - 工作区根目录（session log 存储位置）
 */
export async function runResumeSession(
  sessionId: string,
  deps: AppDependencies,
  cwd?: string,
): Promise<void> {
  const resumeData = await prepareResumeSession(sessionId, deps, cwd);

  await runRepl({
    provider: deps.provider,
    model: deps.env.model,
    tools: deps.tools,
    toolExecutor: deps.toolExecutor,
    toolBusinessContext: deps.toolBusinessContext,
    // ✅ runningSession 已包含所有持久化能力，CLI 层只传这一个对象
    runningSession: resumeData.runningSession,
    initialMessages: resumeData.initialMessages,
  });
}
