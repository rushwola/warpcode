/**
 * mou（谋）段：一次 LLM 流式推理，中脉六段里唯一的"思考"环节。
 *
 * 职责：
 * 1. 经 llm 脏腑把 qi.messages 发往模型，abort 信号透传到底层请求（中断全链路）；
 *    α3 起防御读取 "tools" 脏腑，非空时把 schema 协议轨随请求透传（工具目录的
 *    消息轨由 tool-meridian 目录针负责，base 不依赖工具脉类型）；
 * 2. for-await 消费五类 LlmStreamEvent：text_delta 边收边投影（UI 实时显示）、
 *    tool_call_done 收集、message_done 取完整消息、usage 暂存给 he 段结算、
 *    error 显式转抛（关键：v1 provider 的流错误是 yield 事件而不是 throw，
 *    不转抛就会带着半成品 decision 假成功）；
 * 3. 组装 AssistantDecision 写回 qi.decision，供 xing/fu 段消费。
 *
 * α2 不做 v1 的"中断时用累积文本伪造消息"（stage §8.2）：abort 即抛
 * MeridianAbortError，链上后续段全部不执行，sessions 只保留已完整落桶的消息。
 */
import type {
  LlmMessage,
  LlmToolCallContent,
  LlmToolDefinition,
} from "../../../../llm/provider.js";
import { getToolCalls } from "../../../../llm/provider.js";
import type { ProjectionBus } from "../../../contract/events.js";
import type { TurnQi } from "../../../contract/qi.js";
import { MeridianAbortError } from "../../../kernel/index.js";
import type { LlmZang } from "../../core-zang/llm.js";

/** 中脉名固定为 central；MeridianAbortError 需要带经络名，与 index.ts 常量保持一致。 */
const CENTRAL_MERIDIAN = "central";

/**
 * 工具注册表脏腑的结构性窄视图：mou 段只需要 schemas() 一个方法。
 * 刻意不 import tool-meridian 的 ToolRegistryZang 类型——base 是工具脉之下的
 * 基础人体，反向依赖插件类型会破坏分层；只按脏腑 key 字符串 "tools" 防御读取，
 * 工具脉未装载时 try 返回 undefined，请求与 α2 逐字节一致（不带 tools 字段）。
 */
type ToolSchemaSource = {
  schemas(): Promise<LlmToolDefinition[]>;
};

export async function mouSegment(qi: TurnQi): Promise<void> {
  const llm = qi.zang.llm as LlmZang;
  const projection = qi.zang.projection as ProjectionBus;

  // 协议轨（双轨投影之一）：消息轨目录由 tool-meridian 的 before:cai 目录针注入，
  // 这里只把同一注册表的 schema 投影透传成原生 tools 字段，两轨一致性靠单测锁定。
  const toolsZang = qi.zang.try("tools") as ToolSchemaSource | undefined;
  const toolSchemas = toolsZang ? await toolsZang.schemas() : undefined;

  const stream = llm.streamChat(qi.messages, {
    signal: qi.turn.abort,
    // v2.1-L1：绑定人体的 persona 指定了模型时覆盖 config 的默认模型；
    // 未声明则 undefined，llm 脏腑自行回退 config.llm.model，v2.0 行为不变。
    ...(qi.persona?.llm?.model ? { model: qi.persona.llm.model } : {}),
    // 空数组同样不传：部分兼容 provider 对空 tools 语义处理不一，守空责任在调用方。
    ...(toolSchemas && toolSchemas.length > 0 ? { tools: toolSchemas } : {}),
  });

  /** message_done 携带的完整 assistant 消息；流结束仍缺失说明流不完整。 */
  let message: LlmMessage | undefined;
  /** block-level 工具调用事件；为空时再从完整消息兜底提取（对齐 v1 run-agent）。 */
  const toolCallsFromEvents: LlmToolCallContent[] = [];

  try {
    for await (const event of stream) {
      switch (event.type) {
        case "text_delta":
          // 投影在流外：总线订阅者异常被隔离，不会反噬 turn。
          projection.emit("textDelta", { text: event.text });
          break;
        case "tool_call_done":
          toolCallsFromEvents.push(event.toolCall);
          break;
        case "message_done":
          message = event.message;
          break;
        case "usage":
          // he 段结算时投影；暂存在气上而非直接发，保持"合段负责收尾"的分工。
          qi.lastUsage = event.usage;
          break;
        case "error":
          // provider 把网络/API 错误统一做成流事件（见 openai-compatible.ts），
          // 这里显式转抛，turnRunner 据此走 turnError 分支而不是假成功。
          throw event.error;
      }
    }
  } catch (error) {
    // 兼容两种 adapter 中断风格：signal abort 后停止 yield（正常结束流）或直接抛
    // AbortError。只要信号已 abort，统一收敛成 MeridianAbortError 沿洋葱链上抛。
    if (qi.turn.abort.aborted) throw new MeridianAbortError(CENTRAL_MERIDIAN);
    throw error;
  }

  // 流正常耗尽但信号恰在收尾时 abort：内核只在 handler 边界查信号，
  // 段内补这一次检查，把竞态收敛成与边界检查同构的中断错误。
  if (qi.turn.abort.aborted) throw new MeridianAbortError(CENTRAL_MERIDIAN);

  if (!message) {
    throw new Error("谋段未收到 message_done 事件，LLM 流不完整");
  }

  // 事件优先、消息兜底：某些 provider 可能只在 message_done 里带 tool_call 块。
  const toolCalls =
    toolCallsFromEvents.length > 0 ? toolCallsFromEvents : getToolCalls(message);

  qi.decision = {
    message,
    toolCalls,
    textDeltaCompleted: true,
  };

  // v2.1-L1：把续圈决策显式写到引擎唯一识别的标准位。旧的 decision.toolCalls
  // 保留给 xing/fu 等业务段，引擎不再直接读它（阶段 1 的临时换算随之删除）。
  qi.spirit = { hasNext: toolCalls.length > 0 };
}
