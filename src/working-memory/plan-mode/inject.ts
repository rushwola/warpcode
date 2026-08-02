/**
 * Plan Mode 动态提示注入。
 *
 * 与 todo/inject.ts 同构：Plan Mode 的行为约束不是写死在静态 system prompt 里
 * （静态 prompt 整段会话不变、享受 prompt caching），而是在每次组装模型输入时，
 * 如果当前处于 plan 模式，就**在 messages 末尾追加一条独立 system 消息**。
 *
 * 为什么追加到末尾而不是重建静态 prompt：
 * - 不打断 assistant(tool_calls) → user(tool_result) 配对（OpenAI 协议约束）；
 * - 原始 System Prompt + 历史消息仍命中 prompt caching 前缀，只有这条动态消息 miss；
 * - 工具结果（enter_plan_mode 的返回指引）是离模型决策最近的上下文，这里的 system
 *   消息作为“每轮回答前最后提示”，双保险防止模型多轮工具调用后遗忘只读约束。
 */

import type { LlmMessage } from "../../llm/provider.js";
import { generateMessageId } from "../../llm/message-id.js";

/**
 * Plan Mode 行为指引正文。
 *
 * 措辞刻意明确、祈使句，和 enter_plan_mode 工具返回的指引保持一致：
 * 工具返回是“刚进入 plan 模式时”的即时强化，这里是“每轮模型回答前”的持续提醒。
 */
export const PLAN_MODE_NOTICE = [
  "## Plan Mode（只读规划模式）",
  "",
  "You are in Plan Mode. In this read-only exploration and planning phase:",
  "- You MAY freely use read-only tools: read_file, list_files, glob, grep.",
  "- You MUST NOT edit files, run write commands, or make any changes.",
  "- Use update_todo to outline a concrete step-by-step plan.",
  "- When you have a clear plan, call exit_plan_mode with a plan summary for user approval.",
  "- Do NOT call exit_plan_mode until you have thoroughly explored the problem.",
].join("\n");

/**
 * 在消息末尾追加 Plan Mode 提示。
 *
 * 不可变：返回新数组，不修改入参。非 plan 模式不应调用本函数。
 *
 * @param messages - 已经过上下文裁剪、todo 注入的消息数组
 * @returns 追加了 Plan Mode system 消息的新数组
 */
export function injectPlanModeNotice(messages: LlmMessage[]): LlmMessage[] {
  const noticeMessage: LlmMessage = {
    id: generateMessageId(),
    role: "system",
    content: [{ type: "text", text: PLAN_MODE_NOTICE }],
  };

  // 追加到末尾是安全的：调用模型前最后一条必然是 user（首轮用户输入，后续轮 tool_result），
  // 末尾的 system 消息不打断任何 assistant/tool_result 配对，且语义上是“回答前最后提示”。
  return [...messages, noticeMessage];
}
