import {
  getToolCalls,
  type LlmMessage,
  type LlmProvider,
  type LlmStreamEvent,
  type LlmToolCallContent,
  type LlmToolResultContent,
  type LlmUsage,
} from "../llm/provider.js";
import { compressToolResult } from "../working-memory/context.js";
import { generateMessageId } from "../llm/message-id.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { ToolExecutor } from "../tools/executor.js";
import { ToolRegistry } from "../tools/registry.js";
import { LoopForgeError } from "../utils/errors.js";
import type { RunningSession } from "../session/running-session.js";
import type { TodoItem } from "../working-memory/todo/types.js";
import { assembleModelInput } from "../prompt/assembler.js";
import type { PrepareForInferenceResult } from "../working-memory/context.js";

/**
 * v0.2 agent loop 的默认最大模型调用轮数。
 *
 * 这里的 turn 指“一次模型请求 + 对该请求返回事件的完整消费”。
 * 正常 read_file 闭环通常只需要两轮：
 *
 * 1. 第一轮：模型看到用户问题，决定调用 read_file。
 * 2. 第二轮：模型看到 tool_result，基于文件内容回答用户。
 *
 * 默认 5 轮是一个安全边界：它允许模型在路径写错等小问题上做少量修正，
 * 但又能避免模型反复调用同一个工具导致无限循环。v0.2 还没有 timeout、
 * token budget、runtime reminder 等更高级的 loop guard，因此必须保留硬限制。
 */
const DEFAULT_MAX_TURNS = 50;

/**
 * agent loop 停止原因常量。
 *
 * 这里不用到处散落 "done" / "max_turns" / "error" 字符串，是为了避免运行状态
 * 相关的 magic string。相比 TypeScript enum，`as const` 对象更接近 JSON 字符串协议，
 * 也更适合后续写入 session log 或 CLI 展示。
 */
export const AgentStopReasons = {
  Done: "done",
  MaxTurns: "max_turns",
  Error: "error",
} as const;

/**
 * agent loop 停止原因。
 *
 * - done：模型没有继续请求工具，本次任务自然结束。
 * - max_turns：达到最大轮数，为了防止无限循环而停止。
 * - error：provider 返回错误事件，当前 run 无法继续。
 */
export type AgentStopReason =
  (typeof AgentStopReasons)[keyof typeof AgentStopReasons];

/**
 * agent loop 对外暴露的运行时事件回调。
 *
 * 注意：v0.2 为了保持 manual tool loop 实现简单，callback 暂时直接复用 LLM 层的
 * LlmToolCallContent / LlmToolResultContent，让 CLI 能看到工具调用过程。
 * 这不是长期 UI event 设计，而是当前阶段的最小展示入口。
 *
 * 后续引入 UiEvent / CliEvent 后，应在 agent runtime 层把这些内部事件转换成
 * UI 专用事件，避免 UI 直接依赖 LLM message content block，也避免 UI 展示事件和
 * SessionLogEvent 混用。
 */
export type RunAgentCallbacks = {
  /** 模型文本增量，用于终端实时输出。 */
  onTextDelta?: (text: string) => void | Promise<void>;

  /** provider adapter 已经拼装完成的工具调用请求，用于显示工具即将执行。 */
  onToolCall?: (toolCall: LlmToolCallContent) => void | Promise<void>;

  /** ToolExecutor 执行后的工具结果，用于显示工具成功或失败。 */
  onToolResult?: (toolResult: LlmToolResultContent) => void | Promise<void>;

  /**
   * 模型请求完成后的 token 用量统计，用于会话成本统计。
   * v0.7 新增：每次模型请求完成后触发，用于累计 session usage。
   */
  onUsage?: (usage: LlmUsage) => void | Promise<void>;

  /**
   * Context Manager 处理完成后的元信息（v0.8 新增）。
   *
   * 每次 API round 调用模型前都会触发，用于：
   * - CLI 层展示裁剪提示给用户（当 result.wasTrimmed = true）
   * - 调试时观察 token 数变化和阈值判断
   * - 未来写入 session log 记录裁剪事件
   *
   * 设计原则：agent 层只负责触发事件，展示决策由 CLI / UI 层做。
   */
  onContextPrepared?: (result: PrepareForInferenceResult) => void | Promise<void>;

  /**
   * Todo 状态更新（v0.9 新增）。
   *
   * 模型调用 update_todo 工具、完成一次 todo 覆盖后触发。
   * CLI/UI 层据此重绘 todo 列表，展示最新进度。
   */
  onTodoUpdated?: (items: TodoItem[]) => void | Promise<void>;
};

export type RunAgentHooks = {
  /** 模型请求发送前执行；返回 rejected 表示不发起本轮请求。 */
  beforeModelRound?(input: {
    roundIndex: number;
    messageCount: number;
    estimatedInputTokens: number;
  }): Promise<{ rejected: boolean; reason?: string }>;

  /** 模型 stream 正常消费完成后执行，只观察、不改变控制流。 */
  afterModelRound?(input: {
    roundIndex: number;
    toolCallCount: number;
  }): Promise<void>;

  /** 每个工具执行完成后执行；调用方同时提供原始调用和配对结果。 */
  afterToolCall?(input: {
    toolCall: LlmToolCallContent;
    result: LlmToolResultContent;
  }): Promise<void>;
};

/**
 * runAgent 的输入依赖。
 *
 * 这里显式传入所有依赖，而不是在 runAgent 内部自行创建：
 *
 * - provider：模型调用抽象。
 * - tools：工具注册表，用于导出 LLM 可见的工具 schema。
 * - toolExecutor：工具执行入口。
 * - toolExecutionContext：工具运行时上下文，例如 workspace。
 *
 * 这种依赖注入方式可以保持 main loop 极简，也让测试可以注入 mock provider / mock tool。
 */
export type RunAgentInput = {
  provider: LlmProvider;
  model: string;
  messages: LlmMessage[];
  tools: ToolRegistry;
  toolExecutor: ToolExecutor;
  toolExecutionContext: ToolExecutionContext;
  /**
   * v0.13：在每个模型 round 前取得最新静态 system prompt。
   * skill tool 会在同一个 agent run 中改变活跃技能，这个窄 getter 让下一 round
   * 立即看到重建后的 prompt，同时避免 agent loop 依赖 SkillRegistry 或 Runtime。
   */
  getStaticSystemPrompt?: () => LlmMessage;
  maxTurns?: number;
  /** 运行中的会话上下文，用于自动记录 token 用量 */
  runningSession?: RunningSession;
  callbacks?: RunAgentCallbacks;
  /** v0.14：生命周期 Hook 的窄接口；主循环不依赖具体 Hook 实现。 */
  hooks?: RunAgentHooks;
};

/**
 * runAgent 执行完成后的结果。
 *
 * messages 是本次 agent run 后的最新对话上下文，调用方需要保存它，
 * 用于下一轮用户输入、session replay、context trimming 等后续能力。
 */
export type RunAgentResult = {
  messages: LlmMessage[];
  stopReason: AgentStopReason;
  turnCount: number;

  /**
   * provider 返回 error 事件时的可读错误信息。
   *
   * 这个字段不会进入 LLM 上下文，只用于 CLI / UI 把底层模型服务错误展示给用户，避免
   * 只看到“provider returned an error”这种过于笼统的提示。
   */
  providerError?: string;
};

/**
 * LoopForge 的 v0.2 agent main loop。
 *
 * 这是当前阶段最核心的 harness 逻辑：
 *
 * 1. 将当前 messages 和 tools 发给 LLM。
 * 2. 消费 provider 返回的 LlmStreamEvent。
 * 3. 如果模型只返回文本，则结束本次 run。
 * 4. 如果模型请求工具，则交给 ToolExecutor 执行。
 * 5. 把工具结果作为 tool_result message 追加回 messages。
 * 6. 再次请求 LLM，让模型基于工具结果继续推理。
 *
 * 这个函数不直接依赖 OpenAI SDK，不直接读文件，也不直接知道 read_file 怎么实现。
 * 它只协调 LoopForge 内部抽象：LlmProvider、LlmMessage、LlmStreamEvent、ToolExecutor。
 */
export async function runAgent(input: RunAgentInput): Promise<RunAgentResult> {
  const maxTurns = normalizeMaxTurns(input.maxTurns);

  /**
   * 复制一份 messages，避免直接修改调用方传入的数组。
   *
   * 这样 runAgent 的副作用更清晰：它通过返回 RunAgentResult.messages 告诉调用方
   * “最新上下文是什么”，而不是悄悄 mutate 外部数组。
   */
  const messages = [...input.messages];

  /**
   * v0.9 Todo：构造增强的 toolExecutionContext，注入 sessionState 接口
   * 供 update_todo 等内部状态工具访问 RunningSession 和触发 UI 回调。
   *
   * 不直接把整个 RunningSession 传给工具，而是通过窄接口只暴露 todo 需要的能力。
   */
  const enhancedExecContext = enhanceContextWithTodoState(input);

  for (let turnIndex = 0; turnIndex < maxTurns; turnIndex++) {
    /**
     * v0.13：如果提供了 system prompt getter，当前 round 开始前刷新第一条消息。
     * skill tool 通过 onToolResult 回调执行后已经在 Runtime 端重建了 prompt，
     * 这里通过 getter 拿到最新版本，保证同一次用户任务中加载技能后下一 round 生效。
     */
    if (input.getStaticSystemPrompt) {
      const latest = input.getStaticSystemPrompt();
      if (messages.length > 0 && messages[0].role === "system") {
        messages[0] = latest;
      }
    }

    /**
     * 执行一轮模型调用。
     *
     * 这里把当前最新的 messages 显式传给 runOneModelTurn，而不是让它读取外部状态。
     * 这样单轮模型调用是一个清晰的”输入 messages → 输出 assistant/tool calls”的过程，
     * 更容易测试，也更符合 main loop 依赖内部数据结构的原则。
     *
     * v0.9：传入增强后的 toolExecutionContext（包含 todo sessionState）。
     */
    const turn = await runOneModelTurn({
      ...input,
      roundIndex: turnIndex,
      messages,
      toolExecutionContext: enhancedExecContext,
    });

    /**
     * 如果 provider 在本轮返回 error 事件，说明这次模型调用没有产生可靠的
     * assistant message 或 tool call。此时不继续执行工具，也不伪造消息，直接把
     * 当前 messages 原样返回给调用方，并标记 stopReason = "error"。
     */
    if (turn.stopReason === AgentStopReasons.Error) {
      return {
        messages,
        stopReason: AgentStopReasons.Error,
        turnCount: turnIndex + 1,
        providerError: turn.providerError,
      };
    }

    /**
     * message_done 里的完整 assistant message 是 LLM 对话上下文的 source of truth。
     * 即使本轮中已经通过 tool_call_done 事件看到了工具调用，也仍然要把完整
     * assistant message 写入 messages，保证下一轮请求的上下文完整。
     *
     * Agent 层内聚：自动记录 assistant message 到 session log。
     *
     * v0.8：给 assistant message 加 id，用于 API round 分组。
     */
    if (turn.assistantMessage) {
      const assistantMsgWithId: LlmMessage = {
        ...turn.assistantMessage,
        id: turn.assistantMessage.id ?? generateMessageId(),
      };
      messages.push(assistantMsgWithId);
      await input.runningSession?.recordMessage(assistantMsgWithId);
    }

    /**
     * 没有工具调用，说明模型已经直接回答完用户，本次 agent run 自然结束。
     */
    if (turn.toolCalls.length === 0) {
      return {
        messages,
        stopReason: AgentStopReasons.Done,
        turnCount: turnIndex + 1,
      };
    }

    /**
     * 有工具调用时，交给 ToolExecutor 统一执行。
     *
     * runAgent 不自己查工具、不自己读文件、不自己包装错误结果；这些职责属于工具层。
     *
     * v0.9：传入增强后的 toolExecutionContext（包含 todo sessionState），
     * 这样 update_todo 工具才能访问会话状态。
     */
    const toolResults = await executeToolCalls({
      toolCalls: turn.toolCalls,
      toolExecutor: input.toolExecutor,
      toolExecutionContext: enhancedExecContext,
      runningSession: input.runningSession,
      callbacks: input.callbacks,
      hooks: input.hooks,
    });

    /**
     * OpenAI-compatible 协议中，tool result 需要作为后续 user/tool 侧消息回灌给模型。
     * 在 LoopForge 内部，我们统一表达为一条 role=user、content=tool_result[] 的 LlmMessage。
     * provider adapter 再负责把它转换为外部模型服务需要的具体 message 格式。
     *
     * Agent 层内聚：自动记录 tool result message 到 session log。
     *
     * v0.8：给 tool result message 加 id，用于 API round 分组。
     */
    const toolResultMessage: LlmMessage = {
      id: generateMessageId(),
      role: "user",
      content: toolResults,
    };
    messages.push(toolResultMessage);
    await input.runningSession?.recordMessage(toolResultMessage);
  }

  return {
    messages,
    stopReason: AgentStopReasons.MaxTurns,
    turnCount: maxTurns,
  };
}

/**
 * 单轮模型调用的内部结果。
 *
 * 一轮模型调用可能产生：
 *
 * - assistantMessage：完整 assistant message，用于写入对话上下文。
 * - toolCalls：模型在该 message 中请求的工具调用。
 * - stopReason=error：provider 发生错误，本轮不能继续。
 */
type ModelTurnResult = {
  assistantMessage?: LlmMessage;
  toolCalls: LlmToolCallContent[];
  stopReason?: typeof AgentStopReasons.Error;
  providerError?: string;
};

/**
 * 执行一轮模型调用，并收集本轮产生的完整 assistant message 和 tool calls。
 *
 * provider adapter 已经负责把 SDK stream chunk 转成 LlmStreamEvent，因此这里不解析任何
 * provider-specific 数据结构。这里处理的是 LoopForge 自己的事件协议。
 *
 * v0.11：使用 prompt/assembler 统一编排 context 裁剪、todo 注入、tools 导出。
 * input.messages 的第一条必须是静态 system prompt（由 buildStaticSystemPrompt 生成），
 * 其余为对话历史。
 */
async function runOneModelTurn(
  input: RunAgentInput & { messages: LlmMessage[]; roundIndex: number },
): Promise<ModelTurnResult> {
  /**
   * 本轮模型调用最终完成的 assistant message。
   *
   * provider 会在流式输出结束时通过 message_done 事件交出完整消息。这里先用变量暂存，
   * 等整个 stream 消费完后再返回给外层 runAgent，由外层统一决定是否写入 messages。
   */
  let assistantMessage: LlmMessage | undefined;

  /**
   * 本轮模型调用过程中产生的工具调用请求。
   *
   * tool_call_done 是 block-level 事件，可能在 message_done 之前出现。这里先收集起来，
   * 让本轮 stream 完成后统一交给外层执行工具。
   */
  const toolCallsFromEvents: LlmToolCallContent[] = [];

  /**
   * v0.11：从 messages 中分离静态 system prompt（第一条）和对话历史（其余）。
   *
   * 静态 system prompt 由 buildStaticSystemPrompt 在会话开始时一次性生成，
   * 整段会话不变。assembleModelInput 负责每轮动态裁剪+注入。
   */
  const [staticSystemPrompt, ...history] = input.messages;

  /**
   * v0.11：使用 assembler 统一组装 ModelInput。
   * assembleModelInput 内部会：
   * 1. 拼接 staticSystemPrompt + history
   * 2. 调用 prepareForInference 做 context 裁剪
   * 3. 注入 todo state（动态 system 消息）
   * 4. 导出 tools.toLlmToolDefinitions()
   *
   * 注意：
   * - assembler 是纯数据组装函数，不触发 UI 回调。
   *   onContextPrepared 回调由 run-agent 层在拿到 modelInput 后触发。
   * - assembler 不持有 LlmProvider 引用，只接收它真正需要的最小数据
   *   （contextWindowSize 数字），保持最小依赖原则。
   *   contextWindowSize 由 run-agent 层提前从 provider 查询后传入。
   */
  const currentTodos = input.runningSession?.getTodos() ?? [];
  const contextWindowSize = input.provider.getContextWindowSize(input.model);
  const modelInput = assembleModelInput({
    staticSystemPrompt,
    history,
    contextWindowSize,
    tools: input.tools,
    todos: currentTodos,
  });

  // 触发裁剪回调，让 CLI/UI 层决定是否给用户展示提示。
  // assembler 不感知 UI，原始 contextResult 通过 meta 返回，由 run-agent 层分发事件。
  await input.callbacks?.onContextPrepared?.(modelInput.meta.contextResult);

  /**
   * v0.14：模型请求真正发出前执行 beforeModelRound Hook。
   * estimatedInputTokens 直接复用 Context Manager 已完成的估算，不重复实现 token 计算。
   */
  const beforeRound = await input.hooks?.beforeModelRound?.({
    roundIndex: input.roundIndex,
    messageCount: modelInput.messages.length,
    estimatedInputTokens: modelInput.meta.contextResult.tokenCount,
  });

  if (beforeRound?.rejected) {
    return {
      toolCalls: [],
      stopReason: AgentStopReasons.Error,
      providerError: `beforeModelRound hook rejected this model request: ${beforeRound.reason ?? "no reason provided"}`,
    };
  }

  for await (const event of input.provider.streamChat({
    model: input.model,
    messages: modelInput.messages,
    tools: modelInput.tools,
  })) {
    /**
     * 统一事件分发。
     *
     * handleStreamEvent 只处理 LoopForge 内部的 LlmStreamEvent，不关心底层 SDK chunk。
     * 它会把 text_delta 发给 CLI，把 tool_call_done 收集起来，把 message_done 写入
     * assistantMessage 暂存变量。
     */
    await handleStreamEvent(event, {
      callbacks: input.callbacks,
      toolCalls: toolCallsFromEvents,
      runningSession: input.runningSession,
      setAssistantMessage(message) {
        assistantMessage = message;
      },
    });

    /**
     * provider 已经把底层 SDK 异常转换成 error 事件。
     * main loop 只需要看到统一 error 事件并停止本次 run。
     */
    if (event.type === "error") {
      return {
        toolCalls: [],
        stopReason: AgentStopReasons.Error,
        providerError: event.error.message,
      };
    }
  }

  /**
   * 正常情况下 provider 会同时发出：
   *
   * - tool_call_done：block-level 事件，便于运行时调度和 UI 展示。
   * - message_done：message-level 事件，携带完整 assistant message。
   *
   * 这里保留 fallback：如果某个 provider 只在 message_done 里放 tool_call，
   * 也可以从完整 message 中提取 tool_call，避免 main loop 对 provider 行为过度敏感。
   */
  const toolCalls = toolCallsFromEvents.length > 0
    ? toolCallsFromEvents
    : assistantMessage
      ? getToolCalls(assistantMessage)
      : [];

  /** afterModelRound 只覆盖正常完成的模型请求；provider error 由 onError Hook 处理。 */
  await input.hooks?.afterModelRound?.({
    roundIndex: input.roundIndex,
    toolCallCount: toolCalls.length,
  });

  return { assistantMessage, toolCalls };
}

/**
 * 处理单个 LLM stream event。
 *
 * 这个函数只做事件分发：
 *
 * - text_delta：交给 UI callback 实时显示。
 * - tool_call_done：收集工具调用，并通知 UI。
 * - message_done：保存完整 assistant message。
 * - error：不在这里处理，外层 runOneModelTurn 根据事件类型决定停止。
 */
async function handleStreamEvent(
  event: LlmStreamEvent,
  context: {
    callbacks?: RunAgentCallbacks;
    toolCalls: LlmToolCallContent[];
    setAssistantMessage(message: LlmMessage): void;
    runningSession?: RunningSession;
  },
): Promise<void> {
  switch (event.type) {
    case "text_delta":
      await context.callbacks?.onTextDelta?.(event.text);
      break;

    case "tool_call_done":
      context.toolCalls.push(event.toolCall);
      // Agent 层内聚：自动记录工具调用事件到 session log
      await context.runningSession?.recordToolCall(event.toolCall);
      await context.callbacks?.onToolCall?.(event.toolCall);
      break;

    case "message_done":
      context.setAssistantMessage(event.message);
      break;

    case "error":
      break;

    case "usage":
      // Agent 层内聚：自动记录用量到运行时会话上下文
      await context.runningSession?.recordUsage(event.usage);
      await context.callbacks?.onUsage?.(event.usage);
      break;
  }
}

/**
 * 顺序执行本轮所有工具调用，并返回可回灌给模型的 tool_result blocks。
 *
 * v0.2 暂不实现只读工具并发执行。即使 read_file 是只读且并发安全，当前阶段也先
 * 串行执行，保持 tool loop 易理解。后续工具编排阶段再根据 isReadOnly /
 * isConcurrencySafe 做并发分组。
 */
async function executeToolCalls(input: {
  toolCalls: LlmToolCallContent[];
  toolExecutor: ToolExecutor;
  toolExecutionContext: ToolExecutionContext;
  runningSession?: RunningSession;
  callbacks?: RunAgentCallbacks;
  hooks?: RunAgentHooks;
}): Promise<LlmToolResultContent[]> {
  const results: LlmToolResultContent[] = [];

  // 标记本轮是否有 update_todo 调用——Agent 层统一分发 UI 回调，
  // 不让 tool 层感知 UI（保持工具层纯净、可复用）。
  let todoChanged = false;

  for (const toolCall of input.toolCalls) {
    const result = await input.toolExecutor.execute(toolCall, input.toolExecutionContext);

    /**
     * v0.14：在工具结果持久化和 UI 通知前运行后置 Hook。
     * 这里同时持有原始 toolCall 和对应 result，避免 Runtime 从 toolCallId 或 metadata 猜工具名。
     */
    await input.hooks?.afterToolCall?.({ toolCall, result });

    results.push(result);
    // Agent 层内聚：自动记录工具结果事件到 session log
    await input.runningSession?.recordToolResult(result);
    await input.callbacks?.onToolResult?.(result);

    // v0.9：update_todo 执行成功后，标记 todo 已变化，循环结束后统一触发 UI 回调。
    // 为什么不在 tool.run() 内直接触发？因为 UI 事件分发是 Agent 层职责，
    // 所有其他 onXxx 回调都在这里统一分发（onToolCall/onToolResult/onUsage），
    // todo 也应该保持一致，避免回调分散在 tool 层造成架构混乱。
    if (toolCall.name === "update_todo" && !result.isError) {
      todoChanged = true;
    }
  }

  // update_todo 改变了内存 state，从 RunningSession 读取最新 state 并通知 UI。
  // 这里不从 toolCall.input 读取，是因为 tool.run() 内部可能做了清洗/allDone 清空，
  // RunningSession 才是 todo state 的唯一权威来源。
  if (todoChanged && input.runningSession) {
    await input.callbacks?.onTodoUpdated?.(input.runningSession.getTodos());
  }

  return results;
}

/**
 * 校验并归一化 maxTurns。
 *
 * v0.2 不支持 maxTurns = 0 表示无限制。无限 agent loop 需要 interrupt、timeout、
 * token budget、runtime reminder 等多层保护；当前阶段只保留正整数硬限制。
 */
function normalizeMaxTurns(maxTurns: number | undefined): number {
  const value = maxTurns ?? DEFAULT_MAX_TURNS;

  if (!Number.isInteger(value) || value <= 0) {
    throw new LoopForgeError("maxTurns must be a positive integer.");
  }

  return value;
}

/**
 * v0.9：构造增强的 ToolExecutionContext，注入 todo sessionState。
 *
 * update_todo 工具通过 businessContext.sessionState.todos 访问 RunningSession
 * 中的 todo 读写接口，但刻意做成窄接口（只暴露 getTodos/setTodos），
 * 不让工具获得 recordTurn / recordUsage 等不相关能力。
 *
 * sessionState 的类型定义在 session/state-types.ts，是中立的会话层类型，
 * tools/types.ts 依赖它而不是反向依赖 todo/ 模块，避免模块循环依赖。
 * 未来 Memory/Plan 等功能可以在 SessionState 下扩展自己的子字段。
 *
 * UI 回调（onTodoUpdated）不通过 sessionState 传递——UI 事件分发是 Agent 层职责，
 * 在 executeToolCalls 中统一检测 update_todo 执行完毕后触发，保持工具层纯净。
 *
 * 如果没有 runningSession（纯单轮调用场景），不注入 sessionState，此时
 * update_todo 工具会在 run() 中返回错误提示。
 */
function enhanceContextWithTodoState(
  input: RunAgentInput,
): ToolExecutionContext {
  // 没有 runningSession 的场景（如单轮测试调用），直接返回原 context
  if (!input.runningSession) {
    return input.toolExecutionContext;
  }

  const session = input.runningSession;

  return {
    ...input.toolExecutionContext,
    businessContext: {
      ...input.toolExecutionContext.businessContext,
      sessionState: {
        todos: {
          getTodos: () => session.getTodos(),
          setTodos: (items) => session.setTodos(items),
        },
      },
    },
  };
}
