import type { SessionTodoItem, SessionTodoState } from "../agent/session/state-types.js";

/**
 * Todo 项的状态。
 *
 * - pending：未开始
 * - in_progress：正在进行（任一时刻最多一个）
 * - completed：已完成
 *
 * 重新导出给 todo 模块内部使用；实际值和 SessionTodoItem["status"] 一致，
 * 这里用类型别名保留显式导出，方便其他文件 import。
 */
export type TodoStatus = SessionTodoItem["status"];

/**
 * 单条 Todo 项。
 *
 * v0.9 刻意保持极简：只有三个字段，没有 id / 时间戳 / 优先级 / 嵌套。
 *
 * - content：祈使句描述（"分析项目结构"），展示给用户和注入给模型都用它。
 * - activeForm：现在进行时描述（"正在分析项目结构"），用于 in_progress 状态的 UI 提示。
 * - status：当前状态。
 *
 * 为什么没有 id？因为 update_todo 是完全覆盖语义，不需要"定位某一项"。
 * 模型每次传完整新列表，harness 直接替换旧列表。
 *
 * TodoItem 继承自 SessionTodoItem（中立会话层类型），保持结构一致。
 * 未来如果 todo 模块扩展字段（如 subtask、priority），在这里扩展，不影响中立的 SessionTodoItem。
 */
export type TodoItem = SessionTodoItem;

/**
 * 当前会话的 Todo 状态就是一个 TodoItem 数组。
 *
 * 空数组表示"当前没有待办"——全部完成后 harness 会自动清空成 []。
 */
export type TodoState = TodoItem[];

/**
 * Todo 工具通过 ToolBusinessContext.sessionState.todos 访问会话状态的接口。
 *
 * 继承自中立的 SessionTodoState，保持类型兼容。
 * v0.9 不额外扩展方法——getTodos/setTodos 已足够。
 */
export type TodoSessionState = SessionTodoState;
