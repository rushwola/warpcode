import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import {
  getMessageText,
  type LlmChatRequest,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamEvent,
} from "./provider.js";

/**
 * OpenAI-compatible provider 的初始化参数。
 *
 * 这里仍然使用通用字段名，而不是某个模型服务的专属名称。调用方只需要传入
 * LoopForge 配置层解析后的 apiKey / baseUrl，adapter 内部再把它们交给 OpenAI SDK。
 */
export type OpenAICompatibleProviderOptions = {
  apiKey: string;
  baseUrl: string;
};

/**
 * 基于 OpenAI-compatible Chat Completions 协议的 LLM provider。
 *
 * 很多模型服务都实现了 OpenAI-compatible API，因此这个 adapter 只关心协议形态，
 * 不关心背后具体是哪一家模型服务。这样 main loop 依然只依赖 `LlmProvider` 抽象。
 */
export class OpenAICompatibleProvider implements LlmProvider {
  readonly id = "openai-compatible" as const;

  private readonly client: OpenAI;

  constructor(options: OpenAICompatibleProviderOptions) {
    /**
     * OpenAI SDK 允许通过 baseURL 指向任意 OpenAI-compatible 服务。
     * 这个 SDK 细节只应该存在于 adapter 内部，不应该泄漏到 CLI 或 main loop。
     */
    this.client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseUrl,
    });
  }

  /**
   * 发起一次流式聊天请求。
   *
   * 返回值是 LoopForge 内部的 `LlmStreamEvent` 事件流，而不是 OpenAI SDK 的原始
   * stream chunk。adapter 会完成两件事：
   *
   * 1. 把 OpenAI-compatible 的文本 delta 转换成 `text_delta` 事件，供 CLI 实时显示。
   * 2. 在本地累积完整 assistant 文本，并在结束时发出 `message_done` 事件。
   *
   * 这样 main loop 不需要知道 `choices[0].delta.content` 这类 provider-specific 结构。
   */
  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    let assistantText = "";

    try {
      const stream = await this.client.chat.completions.create({
        model: request.model,
        messages: request.messages.map(toOpenAIMessage),
        stream: true,
      });

      for await (const chunk of stream) {
        const textDelta = chunk.choices[0]?.delta?.content;

        if (!textDelta) {
          continue;
        }

        assistantText += textDelta;
        yield { type: "text_delta", text: textDelta };
      }

      yield {
        type: "message_done",
        message: {
          role: "assistant",
          content: [{ type: "text", text: assistantText }],
        },
      };
    } catch (error) {
      /**
       * 这里把 SDK 或网络层错误统一转换成 LoopForge 内部 error 事件。
       * main loop 只需要处理 `LlmStreamEvent`，不需要分辨 OpenAI SDK 的错误类型。
       */
      yield {
        type: "error",
        error: normalizeError(error),
      };
    }
  }
}

/**
 * 把 LoopForge 内部 message 转换为 OpenAI-compatible message。
 *
 * v0.1 只支持 text content block，所以这里会把所有文本块拼接成 OpenAI-compatible
 * API 需要的字符串 content。未来加入 tool call / file / image 时，应在 adapter 内部
 * 扩展转换逻辑，而不是改变 main loop 的输入结构。
 */
function toOpenAIMessage(message: LlmMessage): ChatCompletionMessageParam {
  const content = getMessageText(message);

  switch (message.role) {
    case "system":
      return { role: "system", content };
    case "user":
      return { role: "user", content };
    case "assistant":
      return { role: "assistant", content };
  }
}

/**
 * 把未知错误值标准化为 Error。
 *
 * JS/TS 中 catch 到的值不一定是 Error，也可能是字符串或任意对象。统一转换后，
 * main loop 和 UI 层可以稳定读取 `error.message`。
 */
function normalizeError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error(String(error));
}
