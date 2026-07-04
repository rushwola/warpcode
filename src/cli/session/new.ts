/**
 * 新建会话的 CLI 层处理。
 *
 * 职责：
 * - 调用 Agent 层创建新会话
 * - 调用通用 REPL 启动会话
 *
 * 为什么独立成文件：
 * 1. ✅ 同领域内聚：list/replay/resume/new 都是 session 子命令，组织方式应该一致
 * 2. ✅ 单一职责：main.ts 只做分发，不做具体执行逻辑
 * 3. ✅ 可扩展：未来加 --model / --provider / --read-only 等启动选项时，只改这个文件
 */

import { createInterface } from "node:readline";
import type { AppDependencies } from "../../agent/bootstrap.js";
import { runRepl } from "../repl.js";
import {
  getLastSession,
  prepareNewSession,
  prepareResumeSession,
} from "../../agent/session/manager.js";
import type { SessionMetadata } from "../../persistence/session-metadata.js";

/**
 * 交互式询问用户是否继续上次会话。
 *
 * 这是纯 CLI 层逻辑：只关心问用户问题、拿答案。
 * 不包含业务决策逻辑（如怎么找 last session）。
 */
async function promptContinueLastSession(
  lastSession: SessionMetadata
): Promise<boolean> {
  const displayName = lastSession.name ?? lastSession.id;
  const time = new Date(lastSession.lastActiveAt).toLocaleString("zh-CN");

  console.log(`检测到上次会话: ${displayName}`);
  console.log(`最后活跃: ${time}, 轮数: ${lastSession.turnCount}`);

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question("是否继续？ (Y/n) ", (answer) => {
      rl.close();
      const shouldContinue = !answer.trim() || answer.toLowerCase() === "y";
      resolve(shouldContinue);
    });
  });
}

/**
 * 新建会话流程。
 *
 * 包含：
 * 1. 检测是否有最近会话，询问用户是否继续
 * 2. 继续 → 走 resume 流程
 * 3. 不继续 → 走新建流程
 *
 * @param name - 会话名（--name 参数）
 * @param deps - 应用依赖
 * @param cwd - 工作区根目录（--cwd 参数，影响 session 持久化目录）
 */
export async function runNewSessionFlow(
  name: string | undefined,
  deps: AppDependencies,
  cwd?: string,
): Promise<void> {
  // effectiveCwd 默认取 deps.workspace.root（即 bootstrap 时用的 cwd）
  const effectiveCwd = cwd ?? deps.workspace.root;

  // 如果用户没有指定名字，检测最近会话并询问是否继续
  const lastSession = await getLastSession(effectiveCwd);
  if (lastSession && !name) {
    const shouldContinue = await promptContinueLastSession(lastSession);
    if (shouldContinue) {
      // 用户选择继续，走 resume 流程
      const resumeData = await prepareResumeSession(lastSession.id, deps, effectiveCwd);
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
      return;
    }
  }

  // 用户选择新建会话，或指定了 --name 参数
  const newSessionData = await prepareNewSession(name, deps, effectiveCwd);
  await runRepl({
    provider: deps.provider,
    model: deps.env.model,
    tools: deps.tools,
    toolExecutor: deps.toolExecutor,
    toolBusinessContext: deps.toolBusinessContext,
    // ✅ runningSession 已包含所有持久化能力，CLI 层只传这一个对象
    runningSession: newSessionData.runningSession,
    initialMessages: newSessionData.initialMessages,
  });
}
