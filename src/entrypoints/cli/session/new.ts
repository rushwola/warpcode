/**
 * 新建会话的 CLI 层处理。
 *
 * 职责：
 * - 检测最近会话，交互式询问是否继续
 * - 通过 createRuntime() 启动 runtime（内部自动 bootstrap）
 * - 通过 runCliRuntime() 进入 CLI 交互循环
 *
 * v0.11.5 重构后：本文件不再直接接触 AppDependencies 或 prepareNewSession 等内部概念，
 * 只调用 createRuntime + runCliRuntime。
 */

import { createInterface } from "node:readline";
import { runCliRuntime } from "../repl.js";
import { createRuntime } from "../../../runtime/index.js";
import { getLastSession } from "../../../session/manager.js";
import type { SessionMetadata } from "../../../persistence/session-metadata.js";
import { runTuiRuntime } from "../../tui/index.js";
import { printWelcomeIfNeeded } from "../welcome.js";
import { shouldForceCliForTerminal, terminalFallbackMessage } from "../../terminal-compat.js";

/**
 * 交互式询问用户是否继续上次会话。
 *
 * 这是纯 CLI 层逻辑：只关心问用户问题、拿答案。
 * 不包含业务决策逻辑（如怎么找 last session）。
 */
async function promptContinueLastSession(
  lastSession: SessionMetadata,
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
 * 2. 继续 → 走 resume 流程（createRuntime with resumeSessionId）
 * 3. 不继续 → 走新建流程（createRuntime with sessionName）
 *
 * v0.17：macOS Terminal.app 下 TUI + 中文 IME 会导致终端闪退，自动降级到 CLI。
 *
 * @param name - 会话名（--name 参数）
 * @param cwd - 工作区根目录（--cwd 参数）
 * @param tui - 是否优先使用 TUI；在 macOS Terminal.app 下会被强制降级到 CLI
 */
export async function runNewSessionFlow(
  name: string | undefined,
  cwd?: string,
  tui = false,
): Promise<void> {
  const effectiveCwd = cwd ?? process.cwd();

  let effectiveTui = tui;
  if (tui && shouldForceCliForTerminal()) {
    process.stderr.write(terminalFallbackMessage());
    effectiveTui = false;
  }

  const runRuntime = effectiveTui ? runTuiRuntime : runCliRuntime;

  // 首次运行欢迎（只在这台机器上从未展示过、且本工作区还没有会话时展示一次）。
  // CLI/TUI 共用：欢迎是纯 stdout 文本，在 Ink 接管终端前打印即可。
  printWelcomeIfNeeded(effectiveCwd);

  // 如果用户没有指定名字，检测最近会话并询问是否继续
  const lastSession = await getLastSession(effectiveCwd);
  if (lastSession && !name) {
    const shouldContinue = await promptContinueLastSession(lastSession);
    if (shouldContinue) {
      // 用户选择继续，走 resume 流程
      const runtime = await createRuntime({
        cwd: effectiveCwd,
        resumeSessionId: lastSession.id,
      });
      await runRuntime(runtime);
      return;
    }
  }

  // 用户选择新建会话，或指定了 --name 参数
  const runtime = await createRuntime({
    cwd: effectiveCwd,
    sessionName: name,
  });
  await runRuntime(runtime);
}
