/**
 * LoopForge CLI 入口文件。
 *
 * 这是整个应用的"最外层"，负责接收用户输入、展示输出、分发给子命令。
 *
 * 架构分层原则（严格遵守从上到下调用）：
 *
 * ┌─────────────────────────────────────────────────────────────┐
 * │  cli 层（本文件所在层）                                       │
 * │  • 职责：参数解析、命令分发、用户交互、格式化输出            │
 * │  • 禁止：直接读写文件、执行业务逻辑、触碰模型 API            │
 * └───────────────────────┬─────────────────────────────────────┘
 *                         ↓ 调用
 * ┌─────────────────────────────────────────────────────────────┐
 * │  agent 层                                                   │
 * │  ├── bootstrap.ts  组装所有基础设施依赖                     │
 * │  └── session/manager.ts  会话管理业务用例                   │
 * │  • 职责：业务流程编排、数据准备、上下文重建                  │
 * │  • 禁止：直接打印到控制台、读 process.argv                   │
 * └───────────────────────┬─────────────────────────────────────┘
 *                         ↓ 调用
 * ┌─────────────────────────────────────────────────────────────┐
 * │  persistence 层                                             │
 * │  • 职责：纯数据读写、JSONL 解析、metadata 读写              │
 * │  • 禁止：任何业务逻辑、用户交互                               │
 * └─────────────────────────────────────────────────────────────┘
 *
 * 为什么这么分：
 * 1. 未来加 TUI / Web / IDE 插件时，agent 层和 persistence 层 100% 复用
 * 2. 业务逻辑可以脱离终端单独测试
 * 3. 每层的变化原因单一：改 UI 只动 cli，改业务只动 agent
 */

import { parseSessionSubcommand } from "./session/parser.js";
import { SESSION_COMMAND, SESSION_CLI_USAGE } from "./session/commands.js";
import { listSessionsCli } from "./session/list.js";
import { runReplaySession } from "./session/replay.js";
import { runResumeSession } from "./session/resume.js";
import { runNewSessionFlow } from "./session/new.js";
import { createAppDependencies } from "../agent/bootstrap.js";

/**
 * CLI 启动入口。
 *
 * 架构职责：命令分发器。
 * 执行流程：解析参数 → 组装基础设施 → 根据命令类型分发给对应处理器
 *
 * 严格遵守的分层原则：
 * 1. 本函数不直接读写任何文件（都交给 agent 层）
 * 2. 本函数不直接执行业务逻辑（都交给 agent 层）
 * 3. 本函数只做"调用下层函数"和"展示结果给用户"
 *
 * 这样设计的好处：未来加 Web 接口时，main 函数换成 HTTP handler，
 * agent 层和 persistence 层代码一行都不用改。
 */
async function main(): Promise<void> {
  // ─── 第一步：解析命令 ───────────────────────────────────────────
  // 纯函数：输入是 process.argv，输出是结构化命令对象
  const command = parseSessionSubcommand(process.argv.slice(2));

  // ─── 第二步：一次性组装所有基础设施 ───────────────────────────────
  // 这是整个应用唯一一次"创建所有依赖"的地方
  // 之后所有业务代码都只消费这个 deps 对象，不再新建基础设施。
  // cwd 从 CLI 参数（--cwd）透传进来，影响 workspace 根目录和 session 持久化位置，
  // 方便在临时目录测试 agent 而不污染真实项目。
  const deps = await createAppDependencies(command.cwd);

  // ─── 第三步：命令分发 ───────────────────────────────────────────
  // 核心架构原则：main.ts 只做"路由分发"，不做具体执行逻辑
  // 所有子命令的具体实现全部内聚到 cli/session/ 子目录下。
  // cwd 透传给每个子命令处理器，用于 session 持久化目录定位。
  switch (command.type) {
    // ─── list 子命令：列出所有会话
    case SESSION_COMMAND.LIST:
      await listSessionsCli(command.cwd);
      return;

    // ─── resume 子命令：恢复历史会话
    case SESSION_COMMAND.RESUME:
      if (command.sessionId) {
        // resume 的完整流程内聚在 session/resume.ts
        await runResumeSession(command.sessionId, deps, command.cwd);
      } else {
        // TODO(v0.7+): 交互式会话选择器
        // 理想体验：列出最近 10 个会话，用户输入数字选择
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
        // TODO(v0.7+): 同样做交互式选择
        console.log(`请指定会话 ID: ${SESSION_CLI_USAGE.replay}`);
        console.log(`查看所有会话: ${SESSION_CLI_USAGE.list}`);
      }
      return;

    // ─── new 命令（无参数默认）：新建会话
    case SESSION_COMMAND.NEW:
      // 新建会话的完整流程（检测最近会话 + 询问是否继续）全部内聚在 session/new.ts
      await runNewSessionFlow(command.name, deps, command.cwd);
      return;
  }
}

/**
 * 顶层兜底错误处理。
 *
 * 设计原则：把所有可能的异常都捕获，友好地展示给用户，不输出堆栈。
 * 这样用户看到的是"会话不存在"，而不是一长串错误调用栈。
 *
 * 未来可以扩展：
 * - 根据错误类型给出不同的提示
 * - 写入错误日志文件
 * - 提示用户如何上报 bug
 */
main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
