#!/usr/bin/env node
/**
 * Warpcode 程序入口点。
 *
 * 顶部 shebang 让编译后的 dist/main.js 可直接作为可执行文件运行；
 * npm install -g 时 npm 会读取 package.json 的 bin 字段建全局命令，
 * 并自动给这个文件 chmod +x。tsx 直接运行 src/main.ts 时 shebang 被当作注释忽略。
 *
 * 架构职责：命令行参数解析 + 子命令分发。
 * 这是整个程序的顶层入口，不属于 cli/ 或 tui/ 任何一个交互模式。
 * cli/ 和 tui/ 是平级的两个交互模式实现，本文件只负责路由。
 *
 * 执行流程：解析 process.argv → 根据命令类型分发给对应处理器
 *
 * v0.11.5 起：本文件完全不接触内核概念（AppDependencies/provider/tools 等）。
 * 需要启动 agent 的子命令（new/resume）内部调用 createRuntime()，
 * 这层封装了 bootstrap、session 准备、runtime 构造等所有内部逻辑。
 */

import { parseSessionSubcommand } from "./entrypoints/cli/session/parser.js";
import { SESSION_COMMAND, SESSION_CLI_USAGE, TOP_LEVEL_COMMAND } from "./entrypoints/cli/session/commands.js";
import { listSessionsCli } from "./entrypoints/cli/session/list.js";
import { runReplaySession } from "./entrypoints/cli/session/replay.js";
import { runResumeSession } from "./entrypoints/cli/session/resume.js";
import { runNewSessionFlow } from "./entrypoints/cli/session/new.js";
import { runDoctorCli } from "./entrypoints/cli/doctor.js";
import { preflightOrExit } from "./entrypoints/cli/preflight.js";
import { runConfigCommand } from "./entrypoints/cli/config/run.js";
import { parseConfigSubcommand, resolveCwd } from "./entrypoints/cli/config/parser.js";
import { runMcpCommand } from "./entrypoints/cli/mcp/run.js";
import { parseMcpSubcommand } from "./entrypoints/cli/mcp/parser.js";
import { runReplV2 } from "./entrypoints/repl-v2/repl.js";
import { runWebServe } from "./entrypoints/web/serve.js";
import { WarpcodeError } from "./utils/errors.js";

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);

  // `warpcode config ...` 子命令：配置管理（初始化模板、查看生效配置、增删凭证）。
  // 在进入交互会话 parser 之前拦截，因为它不需要 preflight/runtime。
  if (rawArgs[0] === "config") {
    const cwd = resolveCwd(rawArgs);
    const exitCode = await runConfigCommand(parseConfigSubcommand(rawArgs.slice(1), cwd));
    process.exitCode = exitCode;
    return;
  }

  // `warpcode mcp ...` 子命令：MCP server 无头管理（list/add/remove/trust/auth/call/...）。
  // 同样在交互会话 parser 之前拦截；需要连接的子命令内部用独立 MCP controller，不需要 model/key。
  if (rawArgs[0] === "mcp") {
    const cwd = resolveCwd(rawArgs);
    const exitCode = await runMcpCommand(parseMcpSubcommand(rawArgs.slice(1), cwd));
    process.exitCode = exitCode;
    return;
  }

  // `warpcode v2 serve`：β2 loopback HTTP/WS server（第三交互入口）。
  // 必须先于 REPL 分支判定；权限回路走投影事件 + 浏览器应答，不接 readline。
  if (rawArgs[0] === "v2" && rawArgs[1] === "serve") {
    process.exitCode = await runWebServe({
      root: process.cwd(),
      args: rawArgs.slice(2),
    });
    return;
  }

  // `warpcode v2`：v2 经络人体的 headless REPL（β2 实验面，工具脉做功回路）。
  // 与 config/mcp 同级早拦截：v2 自带装配/配置栈，不走 v1 preflight 与 session parser。
  if (rawArgs[0] === "v2") {
    process.exitCode = await runReplV2({ root: process.cwd() });
    return;
  }

  // ─── 第一步：解析命令 ───────────────────────────────────────────
  // process.argv 完整结构：
  //   [0] = node 可执行程序路径（如 /usr/local/bin/node）
  //   [1] = 被执行的脚本路径（如 .../src/main.ts）
  //   [2..] = 用户实际输入的参数
  //
  // slice(2) 砍掉前两项固定值，只保留用户参数字符串数组。
  //
  // 例：
  //   `npm run dev`                        → []
  //   `npm run dev -- tui`                 → ["tui"]
  //   `npm run dev -- session list`        → ["session", "list"]
  //   `npm run dev -- session resume abc`  → ["session", "resume", "abc"]
  //
  // parseSessionSubcommand 是纯函数：输入字符串数组，输出结构化命令对象。
  const command = parseSessionSubcommand(rawArgs);

  // ─── 第二步：命令分发 ───────────────────────────────────────────
  // 核心架构原则：main.ts 只做"路由分发"，不做具体执行逻辑
  // 需要启动 agent 的子命令内部自己创建 runtime。
  switch (command.type) {
    // ─── doctor 子命令：启动自检（不进入交互，也不跑 preflight，否则失败时无法诊断）
    case TOP_LEVEL_COMMAND.DOCTOR: {
      const exitCode = await runDoctorCli({
        json: command.json,
        skipNetwork: command.skipNetwork,
      });
      process.exitCode = exitCode;
      return;
    }

    // ─── list 子命令：列出所有会话（只读，不需要 preflight）
    case SESSION_COMMAND.LIST:
      await listSessionsCli(command.cwd);
      return;

    // ─── replay 子命令：只读回放会话（不需要 preflight）
    case SESSION_COMMAND.REPLAY:
      if (command.sessionId) {
        await runReplaySession(command.sessionId, command.cwd);
      } else {
        console.log(`请指定会话 ID: ${SESSION_CLI_USAGE.replay}`);
        console.log(`查看所有会话: ${SESSION_CLI_USAGE.list}`);
      }
      return;

    // ─── resume 子命令：恢复历史会话（启动 runtime，需要 preflight）
    case SESSION_COMMAND.RESUME:
      preflightOrExit();
      if (command.sessionId) {
        await runResumeSession(command.sessionId, command.cwd, command.tui);
      } else {
        console.log(`请指定会话 ID: ${SESSION_CLI_USAGE.resume}`);
        console.log(`查看所有会话: ${SESSION_CLI_USAGE.list}`);
      }
      return;

    // ─── new / tui 命令（默认）：新建会话（启动 runtime，需要 preflight）
    case SESSION_COMMAND.NEW:
      preflightOrExit();
      await runNewSessionFlow(command.name, command.cwd, command.tui);
      return;
  }
}

/**
 * 顶层兜底错误处理。
 *
 * 设计原则：把所有可能的异常都捕获，友好地展示给用户，不输出堆栈。
 */
main().catch((error: unknown) => {
  // main 层只处理启动/分发阶段的错误；runtime 内部的错误由 runtime 的 error 事件处理。
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  if (error instanceof WarpcodeError && error.hint) {
    console.error(`  hint: ${error.hint}`);
  }
  process.exitCode = 1;
});
