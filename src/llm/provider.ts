/**
 * Warpcode 内部使用的、与具体模型服务无关的 LLM 抽象。
 *
 * 这里的核心设计原则是：harness core 只能依赖这些内部类型，不能直接依赖
 * 任何具体模型 SDK。具体 provider adapter 负责在这些内部类型和外部模型
 * 服务要求的请求 / 响应格式之间做转换。
 */

/**
 * Provider adapter 类型。
 *
 * v0.21 起，多 provider 通过 warpcode.jsonc 的 providers 注册表表达，所有内置/自定义
 * provider 都走 openai-compatible adapter；自定义服务用配置里的 `api: "openai-compatible"`
 * 表达，不再有 "custom" 占位。未来新增原生 Anthropic adapter 时扩展此联合。
 */
export type LlmProviderId = "openai-compatible";

/**
 * Warpcode 内部对话记录中允许出现的角色。
 *
 * 注意：即使后续增加 tool call / tool result，它们也先作为 content block 存在，
 * 不在 v0.2 额外引入 provider-specific 的角色类型。
 */
export type LlmRole = "system" | "user" | "assistant";

/**
 * v0.2 使用的最小 JSON Schema 类型。
 *
 * 这里不引入 Zod，而是手写最小 schema，是为了直接学习 LLM tool calling 协议中
 * “工具输入 schema 如何暴露给模型”这个底层机制。后续工具数量变多后，可以再考虑
 * 引入 Zod 或其他 schema 库。
 */
/**
 * 工具输入 schema（JSON Schema 子集）。
 *
 * v1.1 起支持判别联合（oneOf + const），供 lsp 工具按 operation 声明不同参数形状。
 * 绝大多数工具只用 object/properties/required 形态；这里放宽成 JSON Schema 的常用子集，
 * properties 与 oneOf 分支的具体字段不再强类型校验，由各工具自行保证 schema 合法。
 */
export type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  allOf?: JsonSchema[];
  const?: string | number | boolean | null;
  enum?: (string | number | boolean | null)[];
  items?: JsonSchema;
  description?: string;
  minimum?: number;
  maximum?: number;
  default?: unknown;
  [key: string]: unknown;
};

/**
 * 暴露给 LLM 的工具描述。
 *
 * 它只包含模型需要知道的信息：工具名、工具说明和输入 schema。
 * 它不是可执行工具定义，不包含 run 函数、权限、并发等 harness 内部字段。
 */
export type LlmToolDefinition = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
};

/**
 * LLM message 内部的纯文本内容块。
 */
export type LlmTextContent = {
  type: "text";
  text: string;
};

/**
 * assistant message 内部的工具调用内容块。
 *
 * 它表示“模型请求调用某个工具”，不是工具已经执行完成。
 * input 保持 unknown，因为模型生成的参数在 ToolExecutor 校验之前都不可信。
 */
export type LlmToolCallContent = {
  type: "tool_call";
  id: string;
  name: string;
  input: unknown;
};

/**
 * user message 内部的工具结果内容块。
 *
 * 它表示 harness 已经执行某个工具，并把结果回灌给模型。toolCallId 用于把
 * 结果和此前的 tool_call 关联起来。
 */
export type LlmToolResultContent = {
  type: "tool_result";
  toolCallId: string;
  content: string;
  isError?: boolean;

  /**
   * 工具执行元信息只供 harness 调试、session log 和后续 context manager 使用。
   * provider adapter 转换外部 API 消息时不应把 metadata 当作模型可见正文发送。
   */
  metadata?: Record<string, unknown>;
};

/**
 * Warpcode 内部支持的所有 message content block。
 *
 * v0.2 在文本块基础上加入 tool_call / tool_result，这是手写 tool loop 的基础。
 */
export type LlmContentBlock =
  | LlmTextContent
  | LlmToolCallContent
  | LlmToolResultContent;

export type LlmMessageContent = LlmContentBlock[];

/**
 * Warpcode 自己的、与 provider 无关的 message 类型。
 *
 * 这是 harness runtime 和 session log 使用的统一消息结构，不从任何 SDK 复制。
 * provider adapter 负责把它转换成外部模型 API 需要的具体格式。
 */
export type LlmMessage = {
  id?: string;
  role: LlmRole;
  content: LlmMessageContent;
};

/**
 * LLM token 用量统计。
 *
 * 模型完成一次请求后返回的 token 消耗信息，用于成本统计、会话预算等。
 * v0.7 起每个模型请求结束时会触发 usage 事件。
 */
export type LlmUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

/**
 * LLM provider adapter 向 main loop 发出的流式事件。
 *
 * `tool_call_done` 是 content-block-level event，表示 provider adapter 已经把模型
 * 生成的一次工具调用请求拼装完成，main loop 可以把它交给 ToolExecutor 执行。
 * 它不表示工具执行完成；工具执行完成会通过 tool_result content block 回灌给模型。
 */
export type LlmStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call_done"; toolCall: LlmToolCallContent }
  | { type: "message_done"; message: LlmMessage }
  | { type: "usage"; usage: LlmUsage }
  | { type: "error"; error: Error };

/**
 * 与 provider 无关的聊天请求。
 *
 * main loop 从当前维护的 `LlmMessage[]` 状态构造这个请求。tools 是给模型看的工具
 * schema 描述，由 ToolRegistry 从内部 ToolDefinition 投影而来。
 */
export type LlmChatRequest = {
  model: string;
  
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  /**
   * 单次生成的最大输出 token 数（来自 model.limit.output）。
   * undefined 时不传 max_tokens，交由上游默认；adapter 负责映射到具体 API 字段。
   */
  maxTokens?: number;
  /**
   * v0.19：可选的中断信号。
   *
   * 用户发起中断（Stop / 中断重发）时，runtime 把当前 turn 的 AbortSignal 透传到这里。
   * provider adapter 应把它映射到底层 SDK 的 AbortSignal（例如 OpenAI SDK 的
   * `chat.completions.create({ signal })`），并在流式 for-await 中检测 signal.aborted
   * 提前 break，同时关闭 response body / reader，防止连接悬挂。
   */
  signal?: AbortSignal;
};

/**
 * 每个 LLM provider adapter 必须实现的最小接口。
 *
 * main loop 只依赖这个接口。它不应该 import 具体 SDK 类型，也不应该直接解析
 * provider-specific 的 stream chunk。
 */
export interface LlmProvider {
  id: LlmProviderId;
  streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent>;
  getContextWindowSize(model: string): number;
}

/**
 * 从 Warpcode message 中提取所有文本块，并拼接为一个字符串。
 *
 * 这个 helper 只关心文本块，会忽略 tool_call / tool_result。provider adapter 在转换
 * 不同 content block 时，需要分别处理各自语义，而不是把所有 block 都当作文本。
 */
export function getMessageText(message: LlmMessage): string {
  return message.content
    .filter((block): block is LlmTextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/**
 * 从 message 中提取所有工具调用块。
 *
 * main loop 和测试可以通过这个 helper 获取 assistant message 中的工具调用，避免
 * 在多个地方重复手写 content block 过滤逻辑。
 */
export function getToolCalls(message: LlmMessage): LlmToolCallContent[] {
  return message.content.filter(
    (block): block is LlmToolCallContent => block.type === "tool_call",
  );
}
