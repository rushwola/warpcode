/**
 * 恢复会话的 CLI 层处理。
 *
 * 职责：
 * - 调用 createRuntime() 恢复指定会话
 * - 调用 runCliRuntime() 进入 CLI 交互循环
 *
 * v0.11.5 重构后：本文件不再直接接触 AppDependencies 或 prepareResumeSession 等内部概念，
 * 只调用 createRuntime + runCliRuntime。
 */

import { runCliRuntime } from "../repl.js";
import { createRuntime } from "../../../runtime/index.js";
import { runTuiRuntime } from "../../tui/index.js";
import { shouldForceCliForTerminal, terminalFallbackMessage } from "../../terminal-compat.js";

/**
 * 恢复指定会话并启动 REPL/TUI。
 *
 * @param sessionId - 要恢复的会话 ID
 * @param cwd - 工作区根目录（session log 存储位置）
 * @param tui - 是否使用 TUI 模式
 */
export async function runResumeSession(
  sessionId: string,
  cwd?: string,
  tui = false,
): Promise<void> {
  const runtime = await createRuntime({
    cwd,
    resumeSessionId: sessionId,
  });
  let effectiveTui = tui;
  if (tui && shouldForceCliForTerminal()) {
    process.stderr.write(terminalFallbackMessage());
    effectiveTui = false;
  }
  const runRuntime = effectiveTui ? runTuiRuntime : runCliRuntime;
  await runRuntime(runtime);
}
