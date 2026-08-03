/**
 * Runtime 契约层：会话管理 API。
 *
 * 这是交互入口（CLI/TUI/VSCode）访问会话持久化能力的唯一入口。
 * 入口层不直接 import src/persistence/ 或 src/session/，而是通过本门面。
 *
 * 本模块是薄门面：不重新实现逻辑，只把内核（persistence/session）层已有的
 * 会话管理函数透传给入口层。所有会话操作都是独立函数（不需要 AgentRuntime 实例），
 * 因为它们操作的是磁盘上的会话文件，不涉及模型调用或运行时状态。
 */

// 直接 re-export persistence 层的会话管理函数和类型。
// 函数签名保持不变，入口层调用方式不变，只是 import 来源换成 src/runtime/。
export {
  listSessions,
  readSessionMetadata,
  renameSession,
  deleteSession,
  clearAllSessions,
} from "../persistence/session-metadata.js";

export { readSessionEvents } from "../persistence/session-reader.js";

import { getMostRecentSession } from "../persistence/session-metadata.js";

/**
 * 获取最近活跃的会话（用于启动时"是否继续"提示），无会话返回 null。
 */
export async function getLastSession(options: { cwd: string }) {
  return getMostRecentSession(options);
}

export type {
  SessionMetadata,
} from "../persistence/session-metadata.js";

export type {
  SessionLogEvent,
} from "../persistence/session-log.js";
