import type { LlmMessage } from "../llm/provider.js";

/**
 * 估算单个消息的 token 数量（v0.8 第一版：字符数粗略估算）
 *
 * 估算逻辑：
 * - 英文：约 4 字符 = 1 token
 * - 中文：约 1.3 字符 = 1 token
 * - 取平均：3 字符 = 1 token
 * - 每条消息加 5 token 结构开销
 * - 最后乘 1.15 安全系数，宁多勿少
 */
export function estimateMessageTokens(message: LlmMessage): number {
  let totalChars = 0;

  for (const block of message.content) {
    if (block.type === "text") {
      totalChars += block.text.length;
    } else if (block.type === "tool_call") {
      totalChars += block.name.length;
      totalChars += JSON.stringify(block.input).length;
    } else if (block.type === "tool_result") {
      totalChars += block.content.length;
    }
  }

  // 每条消息加 5 字符的结构开销（role 字段、JSON 括号等）
  totalChars += 5;

  // 3 字符 ≈ 1 token，乘 1.15 安全系数，宁多勿少
  return Math.ceil(totalChars / 3 * 1.15);
}

/**
 * 估算消息数组的总 token 数量
 */
export function estimateTokens(messages: LlmMessage[]): number {
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
}
