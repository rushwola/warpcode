import type { RunAgentResult } from "../agent/run-agent.js";
import { getMessageText } from "../llm/provider.js";
import type { SubagentResult, SubagentStats } from "./types.js";

/**
 * 子 Agent 没有生成任何有文本的 assistant 消息时的兜底文案。
 *
 * 出现这种情况通常意味着子 Agent 的 ReAct 循环异常结束（比如 provider error 在
 * 第一条 assistant 消息之前就发生了），或者模型只输出了空文本。用明确的 fallback
 * 文案而不是空字符串，可以让主 Agent 知道这不是“正常完成了但没发现什么”，而是
 * “没有产生可用输出”。
 */
const EMPTY_SUMMARY = "(sub-agent did not produce a final text summary)";

/**
 * 把共享 agent loop 的返回值压缩成主 Agent 可消费的轻量结构。
 *
 * 这是 subagent 和主 Agent 之间的关键信息缩减边界（information reduction boundary）。
 * 子 Agent 内部可能经历多轮模型调用、多次工具执行，messages 数组可能包含数万 token。
 * 本函数只提取三样东西，其余全部丢弃：
 *
 * 1. summary：最后一条有文本的 assistant 消息。这是子 Agent 自己对探索结果的总结。
 * 2. filesAccessed：由调用方在工具执行回调中实时记录的 read_file 成功路径。
 *    不在本函数中再从 messages 扫描提取，因为：
 *    - 工具调用参数来自模型，不可信（模型可能要求读一个文件但实际没读到）
 *    - tool_result 的 metadata.path 是文件系统写入后才产生的，更可靠
 *    - 避免重复遍历 messages 数组
 * 3. stats：运行轮数、工具调用次数、token 用量。这些是轻量元信息，用于主 Agent
 *    做成本估算，不需要回灌完整历史。
 *
 * 不返回的内容：
 * - 子 Agent 的完整 messages（可能包含大量 grep/read_file 结果）
 * - 子 Agent 中间的工具调用和工具结果
 * - 子 Agent 的 ReadTracker 快照
 * - 子 Agent 的 system prompt
 *
 * 如果未来需要更精确的摘要，可以在调用方增加一次额外的 LLM 调用，对完整对话做
 * 语义压缩。v0.15 先这样做，因为：
 * - 子 Agent 的任务描述本身就是“探索并总结”，最后一条 assistant 天然就是总结
 * - 额外调用模型会增加成本和延迟
 * - 最终汇总子 Agent 结果的责任在主 Agent 的下一轮模型调用
 */
export function summarizeSubagentResult(
  result: RunAgentResult,
  task: string,
  filesAccessed: string[],
  stats: Omit<SubagentStats, "turns">,
): SubagentResult {
  // 从 messages 末尾向前扫描，找到第一条有文本的 assistant 消息。
  // 注意：messages 的最后一条不一定是 assistant（可能是 tool_result），
  // 因此需要反向扫描并过滤掉不包含文本块的消息。
  const lastAssistantText = [...result.messages]
    .reverse()
    .filter((message) => message.role === "assistant")
    .map((message) => getMessageText(message).trim())
    .find((text) => text.length > 0);

  // 状态映射：stopReason 来自共享 ReAct 循环，与子 Agent 的状态一一对应。
  // v0.19：aborted（被主 turn 中断）-> cancelled，摘要标注中断。
  const status = result.stopReason === "done"
    ? "completed"
    : result.stopReason === "max_turns"
      ? "max_turns"
      : result.stopReason === "aborted"
        ? "cancelled"
        : "error";

  // v0.19：被中断的子 Agent 摘要末尾标注 cancelled，让主 Agent 知道探索未完成。
  const cancelledSuffix = status === "cancelled" ? " [cancelled by user]" : "";
  const baseSummary = lastAssistantText ?? EMPTY_SUMMARY;

  return {
    task,
    status,
    summary: baseSummary + cancelledSuffix,
    // 去重：同一个文件中可能被多次 read_file，但主 Agent 只需要知道“读过了”。
    filesAccessed: [...new Set(filesAccessed)],
    stats: {
      turns: result.turnCount,
      ...stats,
    },
    // 只有 stopReason 为 error 且 providerError 存在时才带上 error 字段，
    // 避免在 normal 状态下注入空 error 字段。
    ...(result.stopReason === "error" && result.providerError
      ? { error: result.providerError }
      : {}),
  };
}