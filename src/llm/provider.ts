/**
 * LoopForge 内部使用的、与具体模型服务无关的 LLM 抽象。
 *
 * 这里的核心设计原则是：harness core 只能依赖这些内部类型，不能直接依赖
 * 任何具体模型 SDK。具体 provider adapter 负责在这些内部类型和外部模型
 * 服务要求的请求 / 响应格式之间做转换。
 */

/**
 * 当前配置选择的 provider adapter 类型。
 *
 * v0.1 只实现 OpenAI-compatible adapter。保留 `custom` 是为了给后续本地模型、
 * 私有模型服务或其他自定义 adapter 留扩展空间，同时避免 main loop 绑定具体服务。
 */
export type LlmProviderId = "openai-compatible" | "custom";

/**
 * LoopForge 内部对话记录中允许出现的角色。
 *
 * v0.1 只做纯文本聊天，所以这里只保留最小角色集合。tool call / tool result
 * 相关角色或内容块会在后续阶段引入。
 */
export type LlmRole = "system" | "user" | "assistant";

/**
 * LLM message 内部的纯文本内容块。
 *
 * 虽然 v0.1 只支持文本，但 content 仍然设计为 block 结构。这样后续加入
 * tool call、tool result、file、image 等内容类型时，不需要重写整个 message 模型。
 */
export type LlmTextContent = {
  type: "text";
  text: string;
};

/**
 * v0.1 当前支持的所有 message content block。
 *
 * 这个类型现在故意保持很窄，只包含文本块。后续阶段加入工具调用、工具结果、
 * 图片或文件时，它会自然演进成 union 类型。
 */
export type LlmMessageContent = LlmTextContent[];

/**
 * LoopForge 自己的、与 provider 无关的 message 类型。
 *
 * 这是 harness runtime 和 session log 使用的统一消息结构，不从任何 SDK 复制。
 * provider adapter 负责把它转换成外部模型 API 需要的具体格式。
 */
export type LlmMessage = {
  role: LlmRole;
  content: LlmMessageContent;
};

/**
 * LLM provider adapter 向 main loop 发出的流式事件。
 *
 * `streamChat` 返回事件流，而不是直接返回单个完整 message，这样 CLI 可以实时渲染
 * 模型输出。与此同时，adapter 仍然负责累积最终 assistant 回复，并在模型调用完成后
 * 通过 `message_done` 事件交出完整的 assistant message。
 *
 * 这样 main loop 只需要处理统一事件：看到 `text_delta` 就显示，看到 `message_done`
 * 就写入历史，而不需要知道某个 SDK 的 stream chunk 长什么样。
 */
export type LlmStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "message_done"; message: LlmMessage }
  | { type: "error"; error: Error };

/**
 * 与 provider 无关的聊天请求。
 *
 * main loop 从当前维护的 `LlmMessage[]` 状态构造这个请求。选中的 provider adapter
 * 再决定如何把它映射到外部模型 API。
 */
export type LlmChatRequest = {
  model: string;
  messages: LlmMessage[];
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
}

/**
 * 从 LoopForge message 中提取所有文本块，并拼接为一个字符串。
 *
 * v0.1 的 message 只包含文本块，但把这个转换集中在 helper 里，可以避免 CLI、
 * logging、provider 等模块到处散落对 content block 结构的假设。后续加入更多 block
 * 类型时，只需要集中调整这里或新增更明确的转换函数。
 */
export function getMessageText(message: LlmMessage): string {
  return message.content
    .filter((block): block is LlmTextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
}
