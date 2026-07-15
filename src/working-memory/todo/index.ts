/**
 * v0.9 Todo 任务状态模块。
 *
 * 提供结构化的 todo state 管理能力：
 * - update_todo 工具供模型更新任务进度
 * - injectTodoState 在每次模型调用前注入当前 todos
 * - extractTodosFromMessages 用于会话恢复时重建 state
 */
export { updateTodoTool } from "./tool.js";
export { injectTodoState } from "./inject.js";
export { extractTodosFromMessages, isAllCompleted } from "./extract.js";
export type { TodoItem, TodoStatus, TodoState, TodoSessionState } from "./types.js";
