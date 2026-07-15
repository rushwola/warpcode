import type { LlmMessage } from "../../llm/provider.js";
import { generateMessageId } from "../../llm/message-id.js";
import type { TodoItem } from "./types.js";

/**
 * 把 todo state 格式化成 markdown 复选框列表文本。
 *
 * [x] = completed, [>] = in_progress, [ ] = pending
 */
function formatTodosAsMarkdown(todos: TodoItem[]): string {
  return todos
    .map((item) => {
      switch (item.status) {
        case "completed":
          return `- [x] ${item.content}`;
        case "in_progress":
          return `- [>] ${item.content}    <-- in progress`;
        case "pending":
          return `- [ ] ${item.content}`;
      }
    })
    .join("\n");
}

/**
 * 把 todo state 转成一条独立的 system 消息，注入到 messages 中。
 *
 * v0.9 核心设计：
 * - **不修改原数组**（immutable），返回新数组
 * - 空数组 / 全部 completed 时不注入，返回原消息数组引用
 * - **注入位置：追加到 messages 末尾**
 * - 顺序约束：调用方必须先做 context 裁剪，再调用本函数注入 todo——
 *   否则注入的 system 消息会被当成早期历史裁掉
 *
 * ─── 为什么是"追加到末尾"而不是"插在最后一条 user 消息之前" ──────────
 *
 * 早期方案试图"在最后一条 user 消息之前插入"，理由是紧挨用户输入。
 * 但这个方案会破坏 OpenAI 协议：当最后一条 user 消息是 tool_result 时
 * （agent loop 中每轮工具执行完，最后一条必然是 role=user 的 tool_result），
 * 插入位置会变成：
 *
 *   assistant(tool_calls: update_todo, ...)
 *   system(← todo 注入在这里！)         ← ❌ 打断了 tool_calls→tool_result 配对
 *   user(tool_result: [...])
 *
 * OpenAI 协议要求：包含 tool_calls 的 assistant 消息，后面必须紧跟对应的
 * tool_result user 消息，中间不能插入任何其他消息，否则报 400 错误：
 * "An assistant message with 'tool_calls' must be followed by tool messages
 * responding to each 'tool_call_id'"。
 *
 * 追加到末尾是安全的：
 * - 调用模型前，messages 最后一条必然是 user（首轮是用户输入，后续轮是 tool_result）
 * - 在末尾追加 system 消息不打断任何 assistant/tool_result 配对
 * - system 消息是"模型回答前最后的提示"，语义上也最自然
 * - 原始 System Prompt 在最开头不变，prompt caching 前缀仍然命中
 *
 * Prompt caching 影响：
 * - 塞入原始 System Prompt 方案：每次 todo 变化破坏整个前缀缓存 → 成本高
 * - 追加独立 system 消息方案：原始 System Prompt + 历史 messages 缓存命中，
 *   只有末尾动态 todo 消息这一条 miss → 缓存命中率高
 *
 * @param messages - 裁剪后的消息数组（来自 prepareForInference）
 * @param todos - 当前的 todo state
 * @returns 注入了 todo system 消息的新消息数组；不需要注入时返回原数组
 */
export function injectTodoState(
  messages: LlmMessage[],
  todos: TodoItem[],
): LlmMessage[] {
  // ─── 空列表或全 completed 不注入 ─────────────────────────────────────
  if (todos.length === 0) return messages;

  const hasUnfinished = todos.some((t) => t.status !== "completed");
  if (!hasUnfinished) return messages;

  // ─── 格式化 todo 内容 ────────────────────────────────────────────────
  const todoText = formatTodosAsMarkdown(todos);
  const todoMessage: LlmMessage = {
    id: generateMessageId(),
    role: "system",
    content: [
      {
        type: "text",
        text:
          `【当前 Todos】\n` +
          `下面是本次任务的待办清单。完成任务时请立即通过 update_todo 更新状态。\n` +
          `一次只做一个 in_progress 的任务，完成后立即标为 completed。\n\n` +
          `${todoText}`,
      },
    ],
  };

  // ─── 追加到 messages 末尾 ───────────────────────────────────────────
  // 追加是安全的：不会打断 assistant(tool_calls) → user(tool_result) 的配对。
  // todo system 消息作为模型回答前的最后提示，语义也最清晰。
  return [...messages, todoMessage];
}
