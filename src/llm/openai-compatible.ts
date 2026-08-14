import OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
} from "openai/resources/chat/completions";

import {
  getMessageText,
  getToolCalls,
  type LlmChatRequest,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamEvent,
  type LlmToolCallContent,
  type LlmToolDefinition,
  type LlmToolResultContent,
} from "./provider.js";
import { resolveContextWindow } from "./context-window.js";

/**
 * OpenAI-compatible provider 的初始化参数。
 *
 * 这里仍然使用通用字段名，而不是某个模型服务的专属名称。调用方只需要传入
 * Warpcode 配置层解析后的字面值，adapter 内部再把它们交给 OpenAI SDK。
 */
export type OpenAICompatibleProviderOptions = {
  apiKey: string;
  baseUrl: string;
  /**
   * 该 provider 已知模型的 context window 映射（model alias → tokens）。
   * 来自 catalog + 用户 warpcode.jsonc 的 model.limit.context 合并结果。
   */
  modelContext?: Record<string, number>;
  /** 全局强制覆盖（runtime.contextWindow）；数字时覆盖一切模型声明值。 */
  contextWindowOverride?: number | null;
  /** 附加到每个请求的静态 headers（{env:} 插值已在加载期解析为字面值）。 */
  headers?: Record<string, string>;
  /** 附加到每个请求 body 的静态字段。 */
  body?: Record<string, unknown>;
};

/**
 * streaming 过程中暂存的工具调用片段。
 *
 * OpenAI-compatible streaming 里，tool call 的 id、name、arguments 可能分散在多个
 * chunk 中到达。adapter 需要先按 index 累积，等流结束后再转换为 Warpcode 内部的
 * LlmToolCallContent。
 */
type PendingToolCall = {
  id?: string;
  name?: string;
  argumentsText: string;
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
  private readonly modelContext: Record<string, number>;
  private readonly contextWindowOverride: number | null;
  private readonly extraBody: Record<string, unknown>;

  constructor(options: OpenAICompatibleProviderOptions) {
    /**
     * OpenAI SDK 允许通过 baseURL 指向任意 OpenAI-compatible 服务。
     * defaultHeaders 让自建网关可以注入 X-Org 等静态头；这些 {env:} 插值已在
     * 配置加载期解析为字面值，adapter 不再触碰 process.env。
     */
    this.client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseUrl,
      defaultHeaders: options.headers,
    });
    this.modelContext = options.modelContext ?? {};
    this.contextWindowOverride = options.contextWindowOverride ?? null;
    this.extraBody = options.body ?? {};
  }

  /**
   * 获取模型的 context window 大小。
   *
   * v0.21：解析优先级为"全局覆盖 → 该 provider 已知模型声明值 → 128K 兜底"，
   * 不再按模型名做模糊匹配（拼错模型名不应默默命中别的值）。
   */
  getContextWindowSize(model: string): number {
    return resolveContextWindow(model, this.modelContext, this.contextWindowOverride);
  }

  /**
   * 发起一次流式聊天请求。
   *
   * 返回值是 Warpcode 内部的 `LlmStreamEvent` 事件流，而不是 OpenAI SDK 的原始
   * stream chunk。adapter 会完成三件事：
   *
   * 1. 把 OpenAI-compatible 的文本 delta 转换成 `text_delta` 事件，供 CLI 实时显示。
   * 2. 累积 streaming tool call 片段，结束后转换为 `tool_call_done` 事件。
   * 3. 在本地累积完整 assistant message，并在结束时发出 `message_done` 事件。
   *
   * 这样 main loop 不需要知道 `choices[0].delta.content` 或 `delta.tool_calls` 这类
   * provider-specific 结构。
   */
  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    /**
     * 累积本轮 assistant 的文本输出。
     *
     * streaming 时文本会以 delta 形式一小段一小段返回。adapter 一方面把每段 delta
     * 立即 yield 给 CLI 做实时显示，另一方面在本地累积完整文本，最后放进
     * message_done.message，作为后续 LLM 上下文的 source of truth。
     */
    let assistantText = "";

    /**
     * 暂存 streaming 中尚未拼装完成的工具调用。
     *
     * OpenAI-compatible 协议中，同一条 assistant message 里可能同时生成多个 tool call。
     * streaming chunk 会用 index 标识它属于第几个 tool call，所以这里用 Map<index, ...>
     * 按 index 累积 id、name 和 arguments 片段。
     */
    const pendingToolCalls = new Map<number, PendingToolCall>();

    try {
      /**
       * 将 Warpcode 内部请求转换成 OpenAI-compatible 请求。
       *
       * 注意：messages 和 tools 的转换都发生在 adapter 内部。main loop 只知道
       * LlmMessage / LlmToolDefinition，不知道 OpenAI SDK 需要什么字段名。
       */
      const stream = await this.client.chat.completions.create({
        model: request.model,
        messages: toOpenAIMessages(request.messages),
        tools: request.tools?.map(toOpenAITool),
        stream: true,
        stream_options: { include_usage: true },
        // provider.request.body 里的静态字段（经 {env:} 插值后）展开进每个请求。
        ...this.extraBody,
        // v0.21：model.limit.output 映射为 max_tokens。放在 extraBody 之后，使更具体的
        // 单模型上限覆盖 provider 级静态 body；undefined 时不传，交由上游默认。
        ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      }, {
        // v0.19：把 turn 的 AbortSignal 透传给底层 SDK（RequestOptions.signal）。
        // SDK 在 abort 时终止底层 HTTP 请求并停止 yield；runOneModelTurn 也在
        // for-await 中检测 signal.aborted 提前 break。signal 在 options 而非 body。
        signal: request.signal,
      });

      /**
       * 累积 token 用量。
       *
       * OpenAI-compatible streaming API 需要显式请求 stream_options.include_usage = true
       * 才能在流中返回 usage。通常 usage 会在最后一个 chunk 中出现。
       */
      let totalUsage: { inputTokens: number; outputTokens: number; totalTokens: number } | null = null;

      /**
       * 消费底层 SDK 的 streaming chunk。
       *
       * 这里是 provider-specific 边界：`choices[0].delta.content`、`delta.tool_calls`
       * 都是 OpenAI-compatible 协议细节，只能在 adapter 内部出现。
       */
      for await (const chunk of stream) {
        // v0.19：用户中断 -> 提前结束流消费（SDK 也会因 signal abort 停止 yield）。
        if (request.signal?.aborted) break;

        // 累积 token 用量（通常在最后一个 chunk）
        if (chunk.usage) {
          totalUsage = {
            inputTokens: chunk.usage.prompt_tokens,
            outputTokens: chunk.usage.completion_tokens,
            totalTokens: chunk.usage.total_tokens,
          };
        }

        const delta = chunk.choices[0]?.delta;
        const textDelta = delta?.content;

        if (textDelta) {
          /**
           * 文本 delta 有两个去向：
           *
           * 1. 立即 yield 给 CLI，让用户实时看到模型输出。
           * 2. 累积到 assistantText，最后形成完整 assistant message。
           */
          assistantText += textDelta;
          yield { type: "text_delta", text: textDelta };
        }

        /**
         * 累积工具调用 delta。
         *
         * 工具调用参数通常是 JSON 字符串，但在 streaming 中可能被拆成多段。例如：
         * `{ "path"`、`: "README.md"`、` }`。adapter 需要先把这些片段拼起来，
         * 不能让 main loop 处理这种 SDK 细节。
         */
        for (const toolCallDelta of delta?.tool_calls ?? []) {
          const index = toolCallDelta.index;
          const current = pendingToolCalls.get(index) ?? { argumentsText: "" };

          /**
           * 同一个 tool call 的 id / name 可能不会在每个 chunk 都出现。
           * 因此这里采用“有新值就更新，没有就保留旧值”的累积策略。
           */
          current.id = toolCallDelta.id ?? current.id;
          current.name = toolCallDelta.function?.name ?? current.name;
          current.argumentsText += toolCallDelta.function?.arguments ?? "";

          pendingToolCalls.set(index, current);
        }
      }

      // 流结束后发出 usage 事件（如果有）
      if (totalUsage) {
        yield { type: "usage", usage: totalUsage };
      }

      /**
       * stream 结束后，所有 tool call 片段都已经收齐。
       *
       * 这里按 index 排序，保证多个工具调用的顺序与模型生成顺序一致，然后转换成
       * Warpcode 内部的 LlmToolCallContent。
       */
      const toolCalls = [...pendingToolCalls.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, pending], index) => toLlmToolCall(pending, index));

      /**
       * 先发出 block-level 的 tool_call_done 事件。
       *
       * 这个事件用于运行时调度和 CLI 展示，含义是“模型的工具调用请求已经生成完成”，
       * 不表示工具已经执行完成。
       */
      for (const toolCall of toolCalls) {
        yield { type: "tool_call_done", toolCall };
      }

      /**
       * 最后发出 message-level 的 message_done 事件。
       *
       * 完整 assistant message 必须包含本轮生成的文本和工具调用 block。main loop 会把
       * 这条完整 message 写入 LlmMessage[]，作为下一轮模型请求的上下文。
       *
       * 若本轮既没有文本也没有工具调用（典型场景：首个内容 token 到达前被中断，流走 break
       * 而非抛错的竞态），则不 yield 空 message_done——否则会向下游推送一条 content: []
       * 的非法 assistant 消息，下一轮 API 调用会被 400 拒绝。
       */
      if (assistantText || toolCalls.length > 0) {
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            content: [
              ...(assistantText ? [{ type: "text" as const, text: assistantText }] : []),
              ...toolCalls,
            ],
          },
        };
      }
    } catch (error) {
      /**
       * 这里把 SDK 或网络层错误统一转换成 Warpcode 内部 error 事件。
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
 * 把 Warpcode 内部 messages 转换为 OpenAI-compatible messages。
 *
 * 一条内部 LlmMessage 可能包含多个 content block，其中 tool_result 在 OpenAI-compatible
 * 协议里需要转换成独立的 role=tool 消息。因此这里返回扁平数组，而不是一条输入对应
 * 一条输出。
 */
function toOpenAIMessages(messages: LlmMessage[]): ChatCompletionMessageParam[] {
  return messages.flatMap(toOpenAIMessageParts);
}

/**
 * 把单条 Warpcode message 转换为一组 OpenAI-compatible message。
 *
 * v0.2 支持三类内容：text、tool_call、tool_result。provider adapter 负责在这里消化
 * 外部协议差异，main loop 只维护统一的 LlmMessage。
 */
function toOpenAIMessageParts(message: LlmMessage): ChatCompletionMessageParam[] {
  const text = getMessageText(message);

  if (message.role === "system") {
    return text ? [{ role: "system", content: text }] : [];
  }

  if (message.role === "assistant") {
    const toolCalls = getToolCalls(message).map(toOpenAIToolCall);

    return [
      {
        role: "assistant",
        content: text || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
    ];
  }

  const toolResults = message.content.filter(
    (block): block is LlmToolResultContent => block.type === "tool_result",
  );
  const outputMessages: ChatCompletionMessageParam[] = [];

  if (text) {
    outputMessages.push({ role: "user", content: text });
  }

  for (const toolResult of toolResults) {
    outputMessages.push({
      role: "tool",
      tool_call_id: toolResult.toolCallId,
      content: toolResult.content,
    });
  }

  return outputMessages;
}

/**
 * 把 Warpcode 内部工具 schema 转换为 OpenAI-compatible function tool。
 */
function toOpenAITool(tool: LlmToolDefinition): ChatCompletionTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  };
}

/**
 * 把内部工具调用 block 转换为 OpenAI-compatible assistant tool_call。
 */
function toOpenAIToolCall(toolCall: LlmToolCallContent): ChatCompletionMessageToolCall {
  return {
    id: toolCall.id,
    type: "function",
    function: {
      name: toolCall.name,
      arguments: JSON.stringify(toolCall.input ?? {}),
    },
  };
}

/**
 * 把 streaming 中累积的工具调用片段转换为 Warpcode 内部工具调用 block。
 *
 * arguments 是模型生成的 JSON 字符串，不能假设一定合法。解析失败时保留原始字符串，
 * 后续 ToolExecutor 会根据 inputSchema 返回结构化错误结果。
 */
function toLlmToolCall(pending: PendingToolCall, index: number): LlmToolCallContent {
  return {
    type: "tool_call",
    id: pending.id ?? `tool_call_${index}`,
    name: pending.name ?? "unknown_tool",
    input: parseToolArguments(pending.argumentsText),
  };
}

/**
 * 尝试解析工具参数 JSON。
 *
 * 如果模型生成了非法 JSON，这里不让 adapter 抛错中断整个 stream，而是把原始字符串
 * 作为 unknown input 继续传下去，由 ToolExecutor 统一转换成工具错误结果。
 */
function parseToolArguments(argumentsText: string): unknown {
  if (!argumentsText.trim()) {
    return {};
  }

  try {
    return JSON.parse(argumentsText) as unknown;
  } catch {
    return argumentsText;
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
