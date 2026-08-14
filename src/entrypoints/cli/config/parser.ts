/**
 * `warpcode config` 子命令参数解析器。
 *
 * 纯函数：输入剩余参数字符串数组，输出结构化命令对象。形态参考 session/parser.ts。
 * 不做任何 IO，不访问 runtime——校验和执行留给 run.ts。
 */
import path from "node:path";

import { CONFIG_COMMAND, type ConfigCommandType } from "./commands.js";

export type ConfigSubcommand =
  | { type: typeof CONFIG_COMMAND.INIT; global: boolean; force: boolean; cwd: string }
  | { type: typeof CONFIG_COMMAND.SHOW; global: boolean; cwd: string }
  | { type: typeof CONFIG_COMMAND.SET_KEY; id: string; cwd: string }
  | { type: typeof CONFIG_COMMAND.UNSET_KEY; id: string; cwd: string }
  | { type: "unknown"; cwd: string; reason: string; raw: string[] };

/**
 * 解析 `warpcode config ...` 的参数。
 *
 * 约定：
 * - init   [--global] [--force]
 * - show   [--global]
 * - set-key   <provider-id>
 * - unset-key <provider-id>
 *
 * @param args `config` 之后的参数（不含 "config" 本身）
 * @param cwd 已解析的工作区绝对路径
 */
export function parseConfigSubcommand(args: string[], cwd: string): ConfigSubcommand {
  const action = args[0] as ConfigCommandType | undefined;
  const flags = args.slice(1);

  const globalFlag = flags.includes("--global");
  const forceFlag = flags.includes("--force");
  const positional = flags.filter((f) => !f.startsWith("--"));

  switch (action) {
    case CONFIG_COMMAND.INIT:
      return { type: CONFIG_COMMAND.INIT, global: globalFlag, force: forceFlag, cwd };

    case CONFIG_COMMAND.SHOW:
      return { type: CONFIG_COMMAND.SHOW, global: globalFlag, cwd };

    case CONFIG_COMMAND.SET_KEY: {
      const id = positional[0];
      if (!id) {
        return { type: "unknown", cwd, reason: "set-key requires a <provider-id>", raw: args };
      }
      return { type: CONFIG_COMMAND.SET_KEY, id, cwd };
    }

    case CONFIG_COMMAND.UNSET_KEY: {
      const id = positional[0];
      if (!id) {
        return { type: "unknown", cwd, reason: "unset-key requires a <provider-id>", raw: args };
      }
      return { type: CONFIG_COMMAND.UNSET_KEY, id, cwd };
    }

    default:
      return { type: "unknown", cwd, reason: action ? `unknown config action: ${action}` : "no action given", raw: args };
  }
}

/** 供主 parser 复用：从原始 argv 解析 --cwd。 */
export function resolveCwd(args: string[]): string {
  const idx = args.indexOf("--cwd");
  const cwd = idx >= 0 ? args[idx + 1] : undefined;
  return cwd ? path.resolve(cwd) : process.cwd();
}
