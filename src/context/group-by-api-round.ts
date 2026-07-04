import type { LlmMessage } from "../llm/provider.js";

/**
 * 按模型响应的边界给消息数组分组。
 *
 * ─── LoopForge 里 id 是什么 ───
 *
 * 每条 LlmMessage 都有一个 id 字段，本质上就是消息的**主键**——
 * 每条消息（system / user / assistant / tool_result）在被创建时都会生成一个唯一 id。
 *
 * ─── 分组规则 ───
 *
 * 1. 第一条如果是 system prompt，单独成组（永远保留，不参与裁剪）
 * 2. **从头往后扫，每遇到一条"新 id 的 assistant 消息"就切一刀，开始新的一组**
 * 3. assistant 消息 + 它之后到下一个 assistant 之前的所有消息，属于同一组
 * 4. 裁剪时以整个组为单位，不拆开
 *
 * ─── 为什么这样分？ ───
 *
 * 每条 assistant 消息代表"模型的一次回复"，一次回复可能触发多个工具调用。
 * 这些工具的返回结果（tool_result）逻辑上是"这次回复的延续"——直到下一次
 * assistant 消息出现，才算进入新一轮推理。
 *
 * 分组的目的是：**裁剪时不能把"一次回复"和"它触发的工具结果"拆开**——
 * 只留 tool_result 没有触发它的 assistant，或者只留 assistant 没有它的
 * tool_result，模型都会看不懂。
 *
 * ─── 为什么不按"用户输入"分组？ ───
 *
 * "按用户输入分组"意味着一个用户输入到下一个用户输入之间的所有消息算一组。
 * 这种分组在"用户和 agent 频繁一问一答"的场景够用，但在"用户说一句、
 * agent 干半天"的场景（如"实现登录功能" → agent 读 5 个文件 + 改 3 个 +
 * 跑测试，可能几十次模型调用）会形成一个巨大的不可裁剪 group，
 * Context Manager 完全失效。
 *
 * 按 assistant 边界分组粒度更细，避免了这个问题。
 *
 * 代价：同一个"用户交互"内的推理链可能被拆成多个组，裁剪时可能切断。
 * 缓解方式：调大 keepRecentRounds，保留更多组。
 *
 * ─── 术语说明（历史遗留） ───
 *
 * 这个函数的名字沿用 Claude Code 官方的 groupMessagesByApiRound——他们把
 * "每次 assistant 响应对应一次 API 往返"这个单位叫 "API round"。
 * 在 LoopForge 里其实简单地按 assistant.id 边界切就够了，你可以把它
 * 理解为"按模型响应分组"。函数名保留是为了未来对齐参考实现方便。
 *
 * ─── 已知边界情况：孤立 tool_call / tool_result（未处理） ───
 *
 * 本函数只做"按 assistant.id 边界切分组"，**不修复孤立配对**：
 *
 * - "孤立 tool_call"：assistant 消息里有 tool_call，但后面没有对应的 tool_result
 * - "孤立 tool_result"：user 消息里有 tool_result，但前面没有对应的 tool_call
 *
 * 这两种情况在**正常运行**下不会出现（run-agent.ts 的循环保证 tool_call 和
 * tool_result 配对生成）。但在异常场景下可能出现：
 *
 * - 用户 Ctrl+C 中断在 tool_call 已 push、tool_result 未 push 的瞬间
 * - Provider API 错误发生在 tool_call 已生成后
 * - Resume 时读到不完整的 session log
 *
 * **对 API 的影响**：Anthropic Claude 会拒绝孤立配对（"tool_use_id must have
 * a corresponding tool_result"）；OpenAI 相对宽松但也不完全允许。
 *
 * **为什么不修**：目前触发概率极低，实现修复逻辑（参考 Claude Code 的
 * ensureToolResultPairing 函数，src/utils/messages.ts:5133）需要额外的
 * 校验和消息重构，属于过度工程。等真的遇到 API 报错时再实现。
 *
 * **未来实现路径**：在 trimOldMessages 之后 / API 调用之前，加一个
 * ensureToolResultPairing 步骤，把孤立的 tool_call / tool_result 剥离或标记为
 * "aborted"。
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
      // 遇到新 id 的 assistant 消息，切一刀，开始新的分组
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
