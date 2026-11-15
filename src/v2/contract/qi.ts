/**
 * TurnQi：α2 业务对 α1 泛型 Qi 的收窄。
 *
 * α1 的 Qi<TMessages = unknown> 保持不动；base 插件把 messages 收窄为真实
 * LlmMessage，并补上谋段产物等业务字段。TurnQi structurally extends Qi，
 * 传给内核 runMeridian 无需转换。
 */
import type {
  LlmMessage,
  LlmToolCallContent,
  LlmUsage,
} from "../../llm/provider.js";
import type { Qi } from "../kernel/index.js";

/** 谋段产物：一次 LLM 流式推理累积出的完整 assistant 消息。 */
export interface AssistantDecision {
  /** 完整 assistant 消息（落 messages、可回放，红线 6：模型可见物必先进消息）。 */
  message: LlmMessage;
  /** 从 message 提取的工具调用块；α2 非空会被 xing 段 loud fail。 */
  toolCalls: LlmToolCallContent[];
  /** 流式文本是否已收齐（message_done 到达后置 true）。 */
  textDeltaCompleted: boolean;
}

/** α2 的气：中脉六段里唯一流动的数据形状。 */
export interface TurnQi extends Qi<LlmMessage> {
  /** turnRunner 造气时写入的用户原文；ru 段认领后封装成 user message。 */
  userText?: string;
  /** 谋段产物，fu 段据此落消息。 */
  decision?: AssistantDecision;
  /** 行段产物；α3 工具脉填 ToolResult，α2 恒为空数组。 */
  results?: unknown[];
  /** mou 段暂存的最近一次 usage，he 段结算时投影。 */
  lastUsage?: LlmUsage;
}
