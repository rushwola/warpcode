import type { LlmMessage, LlmToolCallContent } from "../../llm/provider.js";
import type { TodoItem, TodoStatus } from "./types.js";

const VALID_STATUSES: TodoStatus[] = ["pending", "in_progress", "completed"];

/**
 * 判断一个未知对象是否是合法的 TodoItem（运行时类型守卫）。
 *
 * 和 tool.ts 里的 validateAndCleanItem 类似，但语义不同：
 * - validateAndCleanItem 用于工具 run() 时校验模型"本次传入"的参数，会 trim 字符串
 * - isValidTodoItem 用于 resume 时从历史消息中"考古"还原 state，只做结构校验不修改值
 *
 * 为什么是两套校验？因为 resume 场景提取出来的 items 会直接写回 state，
 * 不应该再被 trim 一次（原始数据什么样就什么样），保持历史一致性。
 */
function isValidTodoItem(raw: unknown): raw is TodoItem {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const item = raw as Record<string, unknown>;
  return (
    typeof item.content === "string" &&
    item.content.trim().length > 0 &&
    typeof item.status === "string" &&
    VALID_STATUSES.includes(item.status as TodoStatus) &&
    typeof item.activeForm === "string" &&
    item.activeForm.trim().length > 0
  );
}

/**
 * 判断一个 content block 是否是 update_todo 的 tool_call。
 *
 * LLM message 的 content 是 LlmContentBlock[]，可能包含 text / tool_call / tool_result 三种 block。
 * 这个函数是类型守卫，用来从混合数组里类型安全地筛选出 update_todo 的 tool_call block。
 */
function isUpdateTodoCall(
  block: unknown,
): block is LlmToolCallContent {
  if (typeof block !== "object" || block === null) return false;
  const b = block as Record<string, unknown>;
  return b.type === "tool_call" && b.name === "update_todo";
}

/**
 * 从消息数组中提取最近一次 update_todo 调用的 todo 列表。
 *
 * ─── 为什么需要这个函数 ──────────────────────────────────────────────
 *
 * Todo state 平时存在 RunningSession 内存里，但进程退出后（用户 Ctrl+C / 崩溃 /
 * 主动退出），内存清空，下次 session resume 时怎么知道上次任务做到哪了？
 *
 * v0.9 的持久化方案是"不单独写 todo 文件"——因为 agent 工作期间每次调用 update_todo，
 * tool_call 都被自动写进了 session log（.loopforge/sessions/*.jsonl）。resume 时
 * rebuildMessages() 已经把 session log 里的 message 事件重建成 LlmMessage[] 了，
 * 所以只要反向扫描这个数组，找到模型"最后一次"调用 update_todo 传了什么 items，
 * 就能把 todo state 完整恢复出来。
 *
 * ─── 算法步骤 ────────────────────────────────────────────────────────
 *
 * 1. 从后往前扫描（找"最近一次"——旧的调用可能已经过时了）
 * 2. 跳过非 assistant 消息（tool_call 只出现在 assistant 的 content 里）
 * 3. 在 assistant 消息的 content blocks 中找 type=tool_call 且 name=update_todo 的 block
 * 4. 提取 block.input.items 数组
 * 5. 用 isValidTodoItem 过滤掉非法项（防御模型历史输出中的畸形结构）
 * 6. 找到就直接 return（因为是从后往前扫，第一个命中的就是最新的）；扫完没找到返回 []
 *
 * ─── 设计边界 ────────────────────────────────────────────────────────
 *
 * 本函数**只提取、不做语义决策**：
 * - 如果最后一次 update_todo 传的是全 completed（表示上次退出前任务全部完成），
 *   本函数仍会返回那些 completed items，不会自己清空
 * - allDone 判断由调用方（manager.ts 的 prepareResumeSession）负责：
 *   全 completed 时向 RunningSession 传 [] 作为 initialTodos
 *
 * 这样保持单一职责：extract 只负责"从消息里解析数据"，语义决策交给上层用例，
 * 方便未来在其他场景（如 session replay 展示 todo 历史）复用本函数。
 */
export function extractTodosFromMessages(messages: LlmMessage[]): TodoItem[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    // tool_call 只出现在 assistant 消息中，system/user/tool 消息直接跳过
    if (msg.role !== "assistant") continue;

    // assistant 消息的 content 是 LlmContentBlock[]，可能同时包含
    // text（模型的思考/回复文本）和 tool_call（工具调用请求）
    for (const block of msg.content) {
      if (!isUpdateTodoCall(block)) continue;

      // 找到最近一次 update_todo 调用，提取 input.items
      // input 是 unknown 类型（模型输出的 JSON 反序列化结果），需要做类型防御
      const input = (block as LlmToolCallContent).input as
        | Record<string, unknown>
        | undefined;
      const rawItems = input?.items;
      if (!Array.isArray(rawItems)) return [];

      // 过滤掉格式不合法的 items，返回干净的 TodoItem[]
      return rawItems.filter(isValidTodoItem);
    }
  }

  // 整个历史里没有找到 update_todo 调用，返回空数组（表示没有待办任务）
  return [];
}

/**
 * 判断 todo 列表是否"全部完成"（allDone 清空规则）。
 *
 * 抽到独立函数是为了复用：
 * - manager.ts 的 prepareResumeSession 在恢复 todo 时用——如果恢复出来的 items
 *   全是 completed，说明上次退出前任务已经全部完成，应该传 [] 而不是把已完成的旧
 *   任务显示给用户
 * - tool.ts 里 update_todo 工具 run() 也有相同的 allDone 判断逻辑，但它需要在
 *   setTodos 之前、触发 callback 之前判断，所以用自己的内联逻辑（不引用本函数，
 *   避免 tool.ts 依赖 extract.ts 造成不必要的模块耦合）
 *
 * 空数组返回 false——"空"已经表示"没有 todo"，不需要再判全完成。
 */
export function isAllCompleted(todos: TodoItem[]): boolean {
  if (todos.length === 0) return false;
  return todos.every((t) => t.status === "completed");
}
