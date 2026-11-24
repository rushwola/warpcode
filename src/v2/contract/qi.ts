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

/**
 * 工具风险四级（α3 权限经的决策输入）。
 *
 * 放在 contract 而非工具脉插件内：投影事件载荷需要引用它，而 contract 是最底层业务
 * 契约，插件可以向下引用 contract，反向则破坏分层。对齐 v1 BashRiskLevel 五级，
 * 去掉 test_or_build（并入 workspace_write）。
 */
export type ToolRiskLevel =
  | "read_only"
  | "workspace_write"
  | "network_or_external"
  | "dangerous";

/**
 * 行段产物：一次工具调用折回后的结果（α3）。
 *
 * 与 LlmToolResultContent 的区别：它带工具名（投影/调试用，协议块只认 toolCallId），
 * 且是工具脉内部的流控形状；fu 段折回时再投影成协议块进消息（红线 6：模型可见物先进消息）。
 */
export interface ToolOutcome {
  /** 与 assistant 消息里 tool_call 块配对的 id。 */
  toolCallId: string;
  /** 工具名；未知工具拒识时也保留模型请求的名字，便于投影与审计。 */
  name: string;
  /** 文本正文；协议层 tool_result 只吃字符串。 */
  content: string;
  isError?: boolean;
  /** 风险分级、脱敏/截断标志、拒绝原因等 harness 元信息，不直接作为模型正文。 */
  metadata?: Record<string, unknown>;
}

/** 谋段产物：一次 LLM 流式推理累积出的完整 assistant 消息。 */
export interface AssistantDecision {
  /** 完整 assistant 消息（落 messages、可回放，红线 6：模型可见物必先进消息）。 */
  message: LlmMessage;
  /** 从 message 提取的工具调用块；α2 非空会被 xing 段 loud fail。 */
  toolCalls: LlmToolCallContent[];
  /** 流式文本是否已收齐（message_done 到达后置 true）。 */
  textDeltaCompleted: boolean;
}

/**
 * 元神续圈契约（v2.1-L1）：引擎 runBody 唯一读取的终止判定位。
 * 由寄宿元神的段（mou）每圈写入，引擎不认识 decision 等业务结构。
 */
export interface SpiritState {
  /** true=元神要求再跑一圈（如还有工具调用）；false/缺省=本 turn 收口。 */
  hasNext: boolean;
}

/**
 * 一次 turn 携带的人格（v2.1-L1）。结构上与 loader 的 BodyPersona 兼容——
 * contract 层不反向依赖 plugins/loader，只声明 turn 实际消费的字段。
 */
export interface TurnPersona {
  systemPrompt?: string;
  llm?: { providerId: string; model: string };
  temperature?: number;
}

/** α2 的气：中脉六段里唯一流动的数据形状。 */
export interface TurnQi extends Qi<LlmMessage> {
  /** turnRunner 造气时写入的用户原文；ru 段认领后封装成 user message。 */
  userText?: string;
  /** 谋段产物，fu 段据此落消息。 */
  decision?: AssistantDecision;
  /** 行段产物；α2 恒为空数组，α3 起工具脉逐调用填入 ToolOutcome，fu 段折回后清空。 */
  results?: ToolOutcome[];
  /** mou 段暂存的最近一次 usage，he 段结算时投影。 */
  lastUsage?: LlmUsage;
  /**
   * 元神续圈状态（v2.1-L1）。缺省按 false 处理——一圈即收口，
   * 避免默认 true 直接撞 maxSteps 且难以排查。
   */
  spirit?: SpiritState;
  /** 当前绑定人体的人格（v2.1-L1）；未绑定/无 persona 时缺省。 */
  persona?: TurnPersona;
}
