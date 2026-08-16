/**
 * `warpcode mcp` 子命令常量。
 *
 * 形态参考 config/commands.ts：命令动词集中定义，parser/runner 共享。
 * CLI/TUI 已不主动维护，mcp 子命令只做无头管理（list/add/remove/enable/disable/
 * trust/untrust/auth/call/resources/tools），不做交互界面。
 */

export const MCP_COMMAND = {
  LIST: "list",
  ADD: "add",
  REMOVE: "remove",
  ENABLE: "enable",
  DISABLE: "disable",
  TRUST: "trust",
  UNTRUST: "untrust",
  AUTH: "auth",
  CALL: "call",
  RESOURCES: "resources",
  TOOLS: "tools",
} as const;

export type McpCommandType = (typeof MCP_COMMAND)[keyof typeof MCP_COMMAND];

export const MCP_CLI_USAGE = {
  usage:
    "warpcode mcp <list|add|remove|enable|disable|trust|untrust|auth|call|resources|tools> [options]",
  list: "warpcode mcp list [--json] [--cwd <dir>]",
  add: "warpcode mcp add <id> (--stdio <command...> | --url <http-url>) [--env KEY=VAL ...] [--header K=V ...] [--global]",
  remove: "warpcode mcp remove <id> [--global]",
  enable: "warpcode mcp enable <id>",
  disable: "warpcode mcp disable <id>",
  trust: "warpcode mcp trust <id>",
  untrust: "warpcode mcp untrust <id>",
  auth: "warpcode mcp auth <id>",
  call: "warpcode mcp call <id> <tool> [--input-json <json>] [--timeout <ms>]",
  resources: "warpcode mcp resources [id] [--json]",
  tools: "warpcode mcp tools [id] [--json]",
} as const;
