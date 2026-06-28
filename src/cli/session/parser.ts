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

import { SESSION_COMMAND, type SessionCommandType } from "./commands.js";

export type SessionSubcommand =
  | { type: typeof SESSION_COMMAND.NEW; name?: string }
  | { type: typeof SESSION_COMMAND.LIST }
  | { type: typeof SESSION_COMMAND.RESUME; sessionId?: string }
  | { type: typeof SESSION_COMMAND.REPLAY; sessionId?: string };

/**
 * 解析 session 子命令。
 *
 * 输入示例：
 * - ["session", "list"] → { type: "list" }
 * - ["session", "resume", "session-xxx"] → { type: "resume", sessionId: "session-xxx" }
 * - ["--name", "xxx"] → { type: "new", name: "xxx" }
 * - [] → { type: "new" }
 */
export function parseSessionSubcommand(args: string[]): SessionSubcommand {
  // 解析 --name / -n 选项
  let name: string | undefined;
  const remaining: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === "--name" || arg === "-n") {
      name = args[i + 1];
      i++;
      continue;
    }

    remaining.push(arg);
  }

  // 匹配 session 子命令
  if (remaining[0] === "session") {
    const action = remaining[1] as SessionCommandType;
    switch (action) {
      case SESSION_COMMAND.LIST:
        return { type: SESSION_COMMAND.LIST };
      case SESSION_COMMAND.RESUME:
        return { type: SESSION_COMMAND.RESUME, sessionId: remaining[2] };
      case SESSION_COMMAND.REPLAY:
        return { type: SESSION_COMMAND.REPLAY, sessionId: remaining[2] };
    }
  }

  // 默认：新建会话
  return { type: SESSION_COMMAND.NEW, name };
}
