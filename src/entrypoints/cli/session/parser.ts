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
import { SESSION_COMMAND, TOP_LEVEL_COMMAND, type SessionCommandType } from "./commands.js";

export type SessionSubcommand =
  | { type: typeof SESSION_COMMAND.NEW; name?: string; cwd: string; tui: boolean }
  | { type: typeof SESSION_COMMAND.LIST; cwd: string; tui: boolean }
  | { type: typeof SESSION_COMMAND.RESUME; sessionId?: string; cwd: string; tui: boolean }
  | { type: typeof SESSION_COMMAND.REPLAY; sessionId?: string; cwd: string; tui: boolean }
  | { type: typeof TOP_LEVEL_COMMAND.DOCTOR; cwd: string; json: boolean; skipNetwork: boolean };

/**
 * 解析 session 子命令。
 *
 * 默认启动 TUI 模式（v0.16 起）。使用 --cli 切换到传统 CLI 模式。
 *
 * 输入示例：
 * - [] → { type: "new", cwd: ..., tui: true }（默认 TUI）
 * - ["--cli"] → { type: "new", cwd: ..., tui: false }（CLI 模式）
 * - ["tui"] → { type: "new", cwd: ..., tui: true }
 * - ["cli"] → { type: "new", cwd: ..., tui: false }
 * - ["session", "list"] → { type: "list", cwd: ..., tui: false }
 * - ["session", "resume", "xxx"] → { type: "resume", ..., tui: false }
 *
 * 注意：session list/replay 等纯输出命令始终使用 CLI 模式（TUI 不适合非交互输出）。
 * --cwd 接受相对路径，解析为绝对路径。
 */
export function parseSessionSubcommand(args: string[]): SessionSubcommand {
  let name: string | undefined;
  let cwd: string | undefined;
  // 默认 TUI 模式
  let tui = true;
  let explicitCli = false;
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

    if (arg === "--tui") {
      tui = true;
      continue;
    }

    if (arg === "--cli") {
      explicitCli = true;
      continue;
    }

    remaining.push(arg);
  }

  const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd();

  // `doctor` 子命令：启动自检，不进入交互。
  // 支持 `--json`（结构化输出，供 issue 粘贴）和 `--skip-network`（离线环境）。
  if (remaining[0] === "doctor") {
    const json = remaining.includes("--json");
    const skipNetwork = remaining.includes("--skip-network");
    return { type: TOP_LEVEL_COMMAND.DOCTOR, cwd: resolvedCwd, json, skipNetwork };
  }

  // `tui` 子命令：显式 TUI 模式
  if (remaining[0] === "tui") {
    if (remaining[1] === "--resume" && remaining[2]) {
      return { type: SESSION_COMMAND.RESUME, sessionId: remaining[2], cwd: resolvedCwd, tui: true };
    }
    return { type: SESSION_COMMAND.NEW, name, cwd: resolvedCwd, tui: true };
  }

  // `cli` 子命令：显式 CLI 模式
  if (remaining[0] === "cli") {
    return { type: SESSION_COMMAND.NEW, name, cwd: resolvedCwd, tui: false };
  }

  // session 子命令：list/replay 纯输出命令强制 CLI，resume 默认 TUI
  if (remaining[0] === "session") {
    const action = remaining[1] as SessionCommandType;
    switch (action) {
      case SESSION_COMMAND.LIST:
        return { type: SESSION_COMMAND.LIST, cwd: resolvedCwd, tui: false };
      case SESSION_COMMAND.RESUME: {
        const sessionId = remaining[2];
        const resumeTui = !explicitCli; // resume 默认 TUI，除非 --cli
        return sessionId
          ? { type: SESSION_COMMAND.RESUME, sessionId, cwd: resolvedCwd, tui: resumeTui }
          : { type: SESSION_COMMAND.RESUME, cwd: resolvedCwd, tui: resumeTui };
      }
      case SESSION_COMMAND.REPLAY: {
        const sessionId = remaining[2];
        return sessionId
          ? { type: SESSION_COMMAND.REPLAY, sessionId, cwd: resolvedCwd, tui: false }
          : { type: SESSION_COMMAND.REPLAY, cwd: resolvedCwd, tui: false };
      }
    }
  }

  // 默认：新建会话，TUI 模式（除非显式 --cli）
  tui = !explicitCli;
  return name !== undefined
    ? { type: SESSION_COMMAND.NEW, name, cwd: resolvedCwd, tui }
    : { type: SESSION_COMMAND.NEW, cwd: resolvedCwd, tui };
}
