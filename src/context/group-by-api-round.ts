import type { LlmMessage } from "../llm/provider.js";

/**
 * 按 API round 分组消息
 *
 * ─── 什么是 API round？ ───
 *
 * 一次 API round = 一次 "我 → LLM → 我" 的完整往返：
 *   1. 我方：把 messages 数组发给 LLM（通过 provider.streamChat）
 *   2. LLM：思考并生成一条 assistant message
 *   3. 我方：接收这条 assistant message，可能触发 tool 执行
 *
 * 每个 API round 产生**一条**新的 assistant message，这条 message 有唯一 id。
 * "同一个 API round 内的所有消息"指的是：
 *   - 这条 assistant message 本身
 *   - 它触发的 tool 调用的返回结果（tool_result 回灌成的 user message）
 *   - 这些内容会作为下一次 API round 的输入的一部分
 *
 * ─── 分组规则 ───
 *
 * 1. 第一条如果是 system prompt，单独成组（永远保留，不参与裁剪）
 * 2. 用 assistant.message.id 作为分组边界
 * 3. 同一个 API round 的所有消息（assistant + 后续 tool_result）都在同一个组里
 * 4. 裁剪时以整个组为单位，保证同一次 LLM 调用的推理上下文完整
 *
 * ─── 为什么用 API round 而不是"人类 Turn"分组？ ───
 *
 * "人类 Turn"指用户输入到 agent 最终回复之间的完整交互，可能包含多个 API round。
 * 我们选择了更细粒度的 API round 分组，权衡如下：
 *
 * ✅ 优点：
 * - 粒度细，裁剪灵活。特别适合"用户只输入一次、agent 执行很多步"的场景
 *   （如：'实现登录功能' → agent 读文件 + 改文件 + 跑测试，可能 20+ 个 API round）
 *   这种场景按 Turn 分组会变成一个巨大的不可裁剪 group，Context Manager 失效
 * - group 大小相对稳定，token 数量可预测
 * - 符合 API 契约：每个组就是一次 API 调用
 *
 * ⚠️ 缺点：
 * - 同一"人类 Turn"内的推理链可能被拆成多个组，裁剪时可能切断
 *   （例如：assistant 决定读文件 + tool_result → 保留；后续 assistant 分析 → 被裁）
 *
 * ─── 缓解切断推理链的方式 ───
 *
 * 1. 调大 keepRecentRounds（当前默认 10），保留更多历史
 * 2. v0.9+ 做 summary 时，可以让模型总结被裁掉的关键决策
 * 3. 未来可以加"合并连续 tool_call 链"的后处理
 *
 * ─── 参考实现 ───
 *
 * 与 Claude Code 官方 groupMessagesByApiRound 保持一致——他们的经验：
 * "从原来按人类回合分组，改为更细粒度的 API round 分组，让 reactive compact 能
 * 在'单次用户输入的 agentic 会话'里生效——那种场景整个任务就是一个 Turn"
 */
export function groupMessagesByApiRound(messages: LlmMessage[]): LlmMessage[][] {
  const groups: LlmMessage[][] = [];
  let current: LlmMessage[] = [];
  let lastAssistantId: string | undefined;

  let restMessages = messages;

  // 第一条如果是 system prompt，单独成组（永远保留，不参与裁剪）
  if (messages.length > 0 && messages[0].role === "system") {
    groups.push([messages[0]]);
    restMessages = messages.slice(1);
  }

  for (const msg of restMessages) {
    if (
      msg.role === "assistant" &&
      msg.id !== lastAssistantId &&
      current.length > 0
    ) {
      // 遇到新的 assistant 消息，开始新的分组
      groups.push(current);
      current = [msg];
    } else {
      current.push(msg);
    }

    if (msg.role === "assistant") {
      lastAssistantId = msg.id;
    }
  }

  // 处理最后一个组
  if (current.length > 0) {
    groups.push(current);
  }

  return groups;
}
