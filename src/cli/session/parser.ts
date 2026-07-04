/**
 * session 子命令参数解析器。
 *
 * 职责单一：只负责解析与 session 相关的命令行参数。
 * 这是 session 领域 CLI 层的入口解析器。
 *
 * 为什么独立出来：
 * 1. ✅ 单一职责：只关心 session 命令解析，不关心其他领域
 * 2. ✅ 内聚性高：同领域的解析逻辑放一起
 * 3. ✅ 可扩展：未来加 `session delete` / `session rename` 等只改这个文件
 */

import path from "node:path";
import { SESSION_COMMAND, type SessionCommandType } from "./commands.js";

export type SessionSubcommand =
  | { type: typeof SESSION_COMMAND.NEW; name?: string; cwd: string }
  | { type: typeof SESSION_COMMAND.LIST; cwd: string }
  | { type: typeof SESSION_COMMAND.RESUME; sessionId?: string; cwd: string }
  | { type: typeof SESSION_COMMAND.REPLAY; sessionId?: string; cwd: string };

/**
 * 解析 session 子命令。
 *
 * 输入示例：
 * - ["session", "list"] → { type: "list", cwd: process.cwd() }
 * - ["session", "resume", "session-xxx"] → { type: "resume", sessionId: "session-xxx", cwd: ... }
 * - ["--name", "xxx"] → { type: "new", name: "xxx", cwd: ... }
 * - ["--cwd", "/tmp/test"] → { type: "new", cwd: "/tmp/test" }
 * - [] → { type: "new", cwd: process.cwd() }
 *
 * 注意：--cwd 接受相对路径（相对于启动时的 process.cwd()），解析为绝对路径。
 * 所有子命令都支持 --cwd，因为它影响工作区根目录和 session 持久化目录的位置。
 */
export function parseSessionSubcommand(args: string[]): SessionSubcommand {
  // 解析 --name / -n / --cwd 选项
  let name: string | undefined;
  let cwd: string | undefined;
  const remaining: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === "--name" || arg === "-n") {
      name = args[i + 1];
      i++;
      continue;
    }

    if (arg === "--cwd") {
      cwd = args[i + 1];
      i++;
      continue;
    }

    remaining.push(arg);
  }

  // --cwd 解析为绝对路径（相对于进程启动时的 cwd，而不是未来可能切换的 workspace）
  const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd();

  // 匹配 session 子命令
  if (remaining[0] === "session") {
    const action = remaining[1] as SessionCommandType;
    switch (action) {
      case SESSION_COMMAND.LIST:
        return { type: SESSION_COMMAND.LIST, cwd: resolvedCwd };
      case SESSION_COMMAND.RESUME: {
        // 只有用户提供了 sessionId 才带这个字段，避免对象里出现 undefined
        const sessionId = remaining[2];
        return sessionId
          ? { type: SESSION_COMMAND.RESUME, sessionId, cwd: resolvedCwd }
          : { type: SESSION_COMMAND.RESUME, cwd: resolvedCwd };
      }
      case SESSION_COMMAND.REPLAY: {
        const sessionId = remaining[2];
        return sessionId
          ? { type: SESSION_COMMAND.REPLAY, sessionId, cwd: resolvedCwd }
          : { type: SESSION_COMMAND.REPLAY, cwd: resolvedCwd };
      }
    }
  }

  // 默认：新建会话
  return name !== undefined
    ? { type: SESSION_COMMAND.NEW, name, cwd: resolvedCwd }
    : { type: SESSION_COMMAND.NEW, cwd: resolvedCwd };
}
