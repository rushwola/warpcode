/**
 * `warpcode config` 子命令常量。
 *
 * 形态参考 session/commands.ts：命令动词集中定义，parser 与 runner 共享，
 * 避免在两个文件里散落字符串字面量。
 */

export const CONFIG_COMMAND = {
  INIT: "init",
  SHOW: "show",
  SET_KEY: "set-key",
  UNSET_KEY: "unset-key",
} as const;

export type ConfigCommandType = (typeof CONFIG_COMMAND)[keyof typeof CONFIG_COMMAND];

/** `warpcode config` 的用法提示，错误时打印。 */
export const CONFIG_CLI_USAGE = {
  usage: "warpcode config <init|show|set-key|unset-key> [options]",
  init: "warpcode config init [--global] [--force]",
  show: "warpcode config show [--global]",
  setKey: "warpcode config set-key <provider-id>",
  unsetKey: "warpcode config unset-key <provider-id>",
} as const;
