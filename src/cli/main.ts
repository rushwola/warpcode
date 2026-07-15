import { parseSessionSubcommand } from "./session/parser.js";
import { SESSION_COMMAND, SESSION_CLI_USAGE } from "./session/commands.js";
import { listSessionsCli } from "./session/list.js";
import { runReplaySession } from "./session/replay.js";
import { runResumeSession } from "./session/resume.js";
import { runNewSessionFlow } from "./session/new.js";

/**
 * CLI 启动入口。
 *
 * 架构职责：命令分发器。
 * 执行流程：解析参数 → 根据命令类型分发给对应处理器
 *
 * v0.11.5 起：main.ts 完全不接触内核概念（AppDependencies/provider/tools 等）。
 * 需要启动 agent 的子命令（new/resume）内部调用 createRuntime()，
 * 这层封装了 bootstrap、session 准备、runtime 构造等所有内部逻辑。
 *
 * 未来加 Web/TUI 入口时，本函数换成对应的 handler，
 * 内核代码一行都不用改。
 */
async function main(): Promise<void> {
  // ─── 第一步：解析命令 ───────────────────────────────────────────
  // process.argv 完整结构：
  //   [0] = node 可执行程序路径（如 /usr/local/bin/node）
  //   [1] = 被执行的脚本路径（如 .../src/cli/main.ts）
  //   [2..] = 用户实际输入的参数
  //
  // slice(2) 砍掉前两项固定值，只保留用户参数字符串数组。
  //
  // 例：
  //   `npm run dev`                        → []
  //   `npm run dev -- session list`        → ["session", "list"]
  //   `npm run dev -- session resume abc`  → ["session", "resume", "abc"]
  //   `npm run dev -- --name my-task`      → ["--name", "my-task"]
  //   （注：npm run 后要加 `--` 才能把参数透传给底层脚本；
  //    直接用 `npx tsx src/cli/main.ts session list` 不需要 `--`）
  //
  // parseSessionSubcommand 是纯函数：输入字符串数组，输出结构化命令对象，
  // 如 { type: "resume", sessionId: "abc", cwd: undefined, name: undefined }。
  const command = parseSessionSubcommand(process.argv.slice(2));

  // ─── 第二步：命令分发 ───────────────────────────────────────────
  // 核心架构原则：main.ts 只做"路由分发"，不做具体执行逻辑
  // 需要启动 agent 的子命令内部自己创建 runtime。
  switch (command.type) {
    // ─── list 子命令：列出所有会话
    case SESSION_COMMAND.LIST:
      await listSessionsCli(command.cwd);
      return;

    // ─── resume 子命令：恢复历史会话
    case SESSION_COMMAND.RESUME:
      if (command.sessionId) {
        // resume 内部通过 createRuntime 完成 bootstrap + 会话恢复 + REPL 启动
        await runResumeSession(command.sessionId, command.cwd);
      } else {
        // TODO(v0.7+): 交互式会话选择器
        console.log(`请指定会话 ID: ${SESSION_CLI_USAGE.resume}`);
        console.log(`查看所有会话: ${SESSION_CLI_USAGE.list}`);
      }
      return;

    // ─── replay 子命令：只读回放会话
    case SESSION_COMMAND.REPLAY:
      if (command.sessionId) {
        // 回放是纯 CLI 层展示，不需要启动完整 agent 环境
        await runReplaySession(command.sessionId, command.cwd);
      } else {
        console.log(`请指定会话 ID: ${SESSION_CLI_USAGE.replay}`);
        console.log(`查看所有会话: ${SESSION_CLI_USAGE.list}`);
      }
      return;

    // ─── new 命令（无参数默认）：新建会话
    case SESSION_COMMAND.NEW:
      // 新建会话的完整流程内部通过 createRuntime 完成
      await runNewSessionFlow(command.name, command.cwd);
      return;
  }
}

/**
 * 顶层兜底错误处理。
 *
 * 设计原则：把所有可能的异常都捕获，友好地展示给用户，不输出堆栈。
 */
main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
