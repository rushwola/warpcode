/**
 * 工作记忆模块（Working Memory）。
 *
 * 认知架构隐喻中，工作记忆对应人脑的"当前注意力范围"：
 * - 容量有限（受 context window 约束）
 * - 每轮推理都可能变化
 * - 不需要跨会话持久化（session transcript 是日志不是索引）
 * - 动态注入，不参与 prompt caching 静态前缀
 *
 * 包含：
 * - context：对话历史裁剪（prepareForInference）
 * - todo：当前任务进度追踪
 */
export {
  prepareForInference,
  estimateTokens,
  trimOldMessages,
  compressToolResult,
  groupMessagesByApiRound,
  getContextWindowSize,
} from "./context.js";
export { injectTodoState } from "./todo/inject.js";
export { extractTodosFromMessages, isAllCompleted } from "./todo/extract.js";
export { updateTodoTool } from "./todo/tool.js";
export type {
  PrepareForInferenceOptions,
  PrepareForInferenceResult,
} from "./context.js";
export type { TodoItem, TodoStatus, TodoState, TodoSessionState } from "./todo/types.js";
