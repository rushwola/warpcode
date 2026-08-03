/**
 * 从 runtime 的 LlmMessage 历史转换为 TUI Message[]。
 *
 * resume session 时调用，把历史会话记录转为 TUI 可渲染的消息流。
 */

import type { LlmMessage, LlmContentBlock } from "../../runtime/types.js";
import { getMessageText, getToolCalls } from "../../runtime/index.js";
import { summarizeToolInputForUi } from "../shared/ui-adapter.js";
import type { Message } from "./state.js";

let idCounter = 0;
function nextId(): string {
  return `hist-${++idCounter}`;
}

/**
 * 把 LlmMessage[] 转换为 TUI Message[]。
 *
 * 转换规则：
 * - user 消息：提取文本块作为 user message；tool_result 块跳过（已在 tool 消息中体现）
 * - assistant 消息：
 *   - 文本块 → assistant message
 *   - tool_call 块 → tool message（running 状态，但标记为历史，直接显示为完成）
 * - system 消息：跳过
 */
export function convertHistoryToMessages(history: LlmMessage[]): Message[] {
  const messages: Message[] = [];
  let toolSeq = 0;

  for (const msg of history) {
    if (msg.role === "system") continue;

    if (msg.role === "user") {
      const text = extractUserText(msg.content);
      if (text) {
        messages.push({
          id: nextId(),
          kind: "user",
          content: text,
        });
      }
      // tool_result blocks are skipped - they correspond to earlier tool_calls
      continue;
    }

    if (msg.role === "assistant") {
      // 文本内容
      const text = getMessageText(msg);
      if (text && text.trim()) {
        messages.push({
          id: nextId(),
          kind: "assistant",
          content: text,
        });
      }

      // 工具调用
      const toolCalls = getToolCalls(msg);
      for (const tc of toolCalls) {
        toolSeq++;
        const summary = summarizeToolInputForUi(tc.name, tc.input);
        messages.push({
          id: nextId(),
          kind: "tool",
          content: "",
          toolName: tc.name,
          toolStatus: "success", // 历史中的工具调用都已完成
          toolSummary: summary,
        });
      }
    }
  }

  return messages;
}

/** 从 user 消息的 content blocks 中提取文本（跳过 tool_result） */
function extractUserText(blocks: LlmContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && block.text.trim()) {
      parts.push(block.text);
    }
    // tool_result blocks are intentionally skipped
  }
  return parts.join("\n");
}
