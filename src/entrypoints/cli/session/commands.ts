/**
 * session 子命令常量。
 *
 * 为什么要做领域内聚的常量：
 * 1. ✅ 命名空间清晰，一眼就知道是 session 领域的命令
 * 2. ✅ 未来加 config/tool/plugin 等子命令时不会冲突
 * 3. ✅ 同领域的命令集中定义，方便维护
 * 4. ✅ 符合"单一真相来源"原则
 *
 * 行业参考：Git/Docker/GitHub CLI 都采用"领域-动作"的命令组织结构。
 */
export const SESSION_COMMAND = {
  NEW: "new",
  LIST: "list",
  RESUME: "resume",
  REPLAY: "replay",
} as const;

export type SessionCommandType = typeof SESSION_COMMAND[keyof typeof SESSION_COMMAND];

/**
 * 顶层非 session 子命令。v0.17 加入 doctor；未来加 config/tool 等继续扩展。
 * 这些命令不需要启动 agent runtime，纯输出后退出。
 */
export const TOP_LEVEL_COMMAND = {
  DOCTOR: "doctor",
} as const;

export type TopLevelCommandType = typeof TOP_LEVEL_COMMAND[keyof typeof TOP_LEVEL_COMMAND];

/**
 * session 子命令的 CLI 用法示例。
 *
 * 统一输出给用户的帮助信息，避免每个地方各写各的。
 */
export const SESSION_CLI_USAGE = {
  resume: "agentloom session resume <session-id>",
  replay: "agentloom session replay <session-id>",
  list: "agentloom session list",
} as const;
