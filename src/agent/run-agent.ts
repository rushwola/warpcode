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
import { WarpcodeError } from "../utils/errors.js";
import type { RunningSession } from "../session/running-session.js";
import { assembleModelInput } from "../prompt/assembler.js";
import type {
  AgentConfig,
  AgentRunInput,
  RunAgentCallbacks,
  RunAgentHooks,
} from "./agent-config.js";

export type {
  AgentConfig,
  AgentRunInput,
  RunAgentCallbacks,
  RunAgentHooks,
} from "./agent-config.js";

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
  /** v0.19：用户中断（Stop / 中断重发），transcript 已修复。 */
  Aborted: "aborted",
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
 * Warpcode 的 v0.2 agent main loop。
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
 * 它只协调 Warpcode 内部抽象：LlmProvider、LlmMessage、LlmStreamEvent、ToolExecutor。
 */
export async function runAgent(
  config: AgentConfig,
  input: AgentRunInput,
): Promise<RunAgentResult> {
  const maxTurns = normalizeMaxTurns(config.maxTurns);

  /**
   * 复制一份 messages，避免直接修改调用方传入的数组。
   *
   * 这样 runAgent 的副作用更清晰：它通过返回 RunAgentResult.messages 告诉调用方
   * “最新上下文是什么”，而不是悄悄 mutate 外部数组。
   */
  const messages = [...input.messages];

  /**
   * v0.9 Todo / v1.0 MCP：构造增强的 toolExecutionContext，注入 sessionState 接口
   * 供 update_todo / tool_search 等内部状态工具访问 RunningSession。
   *
   * 不直接把整个 RunningSession 传给工具，而是通过窄接口只暴露各工具需要的能力。
   */
  const enhancedExecContext = enhanceContextWithSessionState(
    input.toolExecutionContext,
    input.runningSession,
  );

  for (let turnIndex = 0; turnIndex < maxTurns; turnIndex++) {
    // v0.19：轮间检查中断。上一轮的工具结果已完整回灌，messages 合法，直接退出。
    if (input.signal?.aborted) {
      return { messages, stopReason: AgentStopReasons.Aborted, turnCount: turnIndex };
    }

    /**
     * v0.13：如果提供了 system prompt getter，当前 round 开始前刷新第一条消息。
     * skill tool 通过 onToolResult 回调执行后已经在 Runtime 端重建了 prompt，
     * 这里通过 getter 拿到最新版本，保证同一次用户任务中加载技能后下一 round 生效。
     */
    if (config.getStaticSystemPrompt) {
      const latest = config.getStaticSystemPrompt();
      if (messages.length > 0 && messages[0].role === "system") {
        messages[0] = latest;
      }
    }

    /**
     * 执行一轮模型调用。
     *
     * AgentConfig 描述稳定能力，AgentRunInput 描述本次运行状态；单轮函数继续只接收
     * 它真正需要的字段，避免重新合并成一个宽参数对象。
     */
    const turn = await runOneModelTurn({
      config,
      runInput: input,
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
     * v0.19 Case A / B-variant：中断发生在模型流式输出过程中（message_done 未到达，
     * 已用累积文本构造文本消息），或流刚结束、工具未执行（message_done 已到达，
     * assistant 消息含 tool_calls）。
     *
     * 把已收到的 assistant 消息写入历史；若含 tool_calls（尚未执行），为每个 tool_use
     * 合成 cancelled result，保证 transcript 中每个 tool_use 都有配对 tool_result。
     */
    if (input.signal?.aborted) {
      if (hasAssistantContent(turn.assistantMessage)) {
        const assistantMsgWithId: LlmMessage = {
          ...turn.assistantMessage!,
          id: turn.assistantMessage!.id ?? generateMessageId(),
        };
        messages.push(assistantMsgWithId);
        await input.runningSession?.recordMessage(assistantMsgWithId);

        const pendingToolCalls =
          turn.toolCalls.length > 0
            ? turn.toolCalls
            : getToolCalls(assistantMsgWithId);
        if (pendingToolCalls.length > 0) {
          const cancelledResults = pendingToolCalls.map((tc) =>
            synthesizeCancelledResult(tc, "[Cancelled by user before execution]"),
          );
          for (const r of cancelledResults) {
            await input.runningSession?.recordToolResult(r);
            await input.callbacks?.onToolResult?.(r);
          }
          const toolResultMessage: LlmMessage = {
            id: generateMessageId(),
            role: "user",
            content: cancelledResults,
          };
          messages.push(toolResultMessage);
          await input.runningSession?.recordMessage(toolResultMessage);
        }
      }
      // 无 token 输出即中断（abort 在第一个 token 前）：不创建消息，transcript 保持合法。
      return { messages, stopReason: AgentStopReasons.Aborted, turnCount: turnIndex + 1 };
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
    if (hasAssistantContent(turn.assistantMessage)) {
      const assistantMsgWithId: LlmMessage = {
        ...turn.assistantMessage!,
        id: turn.assistantMessage!.id ?? generateMessageId(),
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
     */
    const toolResults = await executeToolCalls({
      toolCalls: turn.toolCalls,
      toolExecutor: config.toolExecutor,
      toolExecutionContext: enhancedExecContext,
      runningSession: input.runningSession,
      callbacks: input.callbacks,
      hooks: input.hooks,
      signal: input.signal,
    });

    /**
     * OpenAI-compatible 协议中，tool result 需要作为后续 user/tool 侧消息回灌给模型。
     * 在 Warpcode 内部，我们统一表达为一条 role=user、content=tool_result[] 的 LlmMessage。
     * provider adapter 再负责把它转换为外部模型服务需要的具体 message 格式。
     */
    const toolResultMessage: LlmMessage = {
      id: generateMessageId(),
      role: "user",
      content: toolResults,
    };
    messages.push(toolResultMessage);
    await input.runningSession?.recordMessage(toolResultMessage);

    /**
     * v0.19 Case B：中断发生在工具执行期间。executeToolCalls 已保证每个 tool_use
     * 都有配对 result（在途工具被 abort 后的真实/终止结果 + 未启动工具的合成 cancelled），
     * transcript 合法，直接退出。
     */
    if (input.signal?.aborted) {
      return { messages, stopReason: AgentStopReasons.Aborted, turnCount: turnIndex + 1 };
    }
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
 * provider-specific 数据结构。这里处理的是 Warpcode 自己的事件协议。
 *
 * v0.11：使用 prompt/assembler 统一编排 context 裁剪、todo 注入、tools 导出。
 * input.messages 的第一条必须是静态 system prompt（由 buildStaticSystemPrompt 生成），
 * 其余为对话历史。
 */
async function runOneModelTurn(input: {
  config: AgentConfig;
  runInput: AgentRunInput;
  messages: LlmMessage[];
  roundIndex: number;
  toolExecutionContext: ToolExecutionContext;
}): Promise<ModelTurnResult> {
  const { config, runInput } = input;
  /**
   * 本轮模型调用最终完成的 assistant message。
   *
   * provider 会在流式输出结束时通过 message_done 事件交出完整消息。这里先用变量暂存，
   * 等整个 stream 消费完后再返回给外层 runAgent，由外层统一决定是否写入 messages。
   */
  let assistantMessage: LlmMessage | undefined;

  /**
   * v0.19 Case A：模型流式输出过程中若被中断，message_done 不会到达，
   * assistantMessage 不会被设置。此时用已 stream 出的文本构造一条完整 assistant
   * 文本消息写入历史（design §7.1：保留真实输出，向用户与 resume 诚实）。
   */
  let accumulatedText = "";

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
  const currentTodos = runInput.runningSession?.getTodos() ?? [];
  // v1.0 MCP：本会话已从 deferred 实体化的工具名集合（tool_search 结果即加载）。
  const loadedMcpTools = runInput.runningSession
    ? new Set(runInput.runningSession.getLoadedMcpTools())
    : undefined;
  // v1.2：workspace 诊断动态段（每轮取一次，编辑/修复后错误集合会变）。getter 由 runtime
  // 提供，内部有 30s 节流 + 500ms 竞速预算 + LRU 已投递去重，失败时返回 null 不拖慢主循环。
  const workspaceDiagnosticsText = config.getWorkspaceDiagnostics
    ? await config.getWorkspaceDiagnostics()
    : undefined;
  // v1.2.1：编辑活动上下文（VSCode 入口专属）。不走 getter 异步计算——这是状态读取，
  // 同步即可；CLI/TUI 入口不构造 this 字段，getter 返回 null，assembler 自然跳过。
  const workspaceActivity = config.getWorkspaceActivity?.() ?? null;
  // 优先用配置层已解析好的 contextWindow（含 model.limit.context/全局覆盖），避免用上游
  // model id 反查按别名建键的 provider 映射时查不到、错误回退到 128K（别名 ≠ 上游 id 时）。
  const contextWindowSize =
    config.contextWindow ?? config.provider.getContextWindowSize(config.model);
  const modelInput = assembleModelInput({
    staticSystemPrompt,
    history,
    contextWindowSize,
    // 用 model.limit.output 作为输出预留；未声明时由 prepareForInference 回退到默认 20K。
    reserveForOutput: config.maxOutputTokens,
    tools: config.tools,
    todos: currentTodos,
    // v0.16.1：把当前权限模式透传给 assembler，plan 模式下追加只读约束提示。
    mode: config.toolExecutor.permissionGate.getMode(),
    // v0.21：debug 日志开关来自 config.runtime.contextDebug（经 AgentConfig 透传）。
    contextDebug: config.contextDebug,
    // v1.0 MCP：MCP 注入来源 + 会话级已加载集合（未配置 MCP 时均为 undefined）。
    mcpSource: config.mcpSource,
    loadedMcpTools,
    // v1.2：workspace 诊断动态段（由 runtime getter 每轮计算）。
    workspaceDiagnosticsText,
    // v1.2.1：编辑器活动上下文（VSCode 入口）。CLI/TUI 入口不传，字段为 null。
    workspaceActivity,
    workspaceActivityNow: Date.now(),
  });

  // 触发裁剪回调，让 CLI/UI 层决定是否给用户展示提示。
  // assembler 不感知 UI，原始 contextResult 通过 meta 返回，由 run-agent 层分发事件。
  await runInput.callbacks?.onContextPrepared?.(modelInput.meta.contextResult);

  /**
   * v0.14：模型请求真正发出前执行 beforeModelRound Hook。
   * estimatedInputTokens 直接复用 Context Manager 已完成的估算，不重复实现 token 计算。
   */
  const beforeRound = await runInput.hooks?.beforeModelRound?.({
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

  /**
   * v0.19：把 turn 的 AbortSignal 透传给 provider。adapter 应把它映射到底层 SDK
   * 的 AbortSignal，并在 signal abort 时停止 yield / 关闭 response body，防止连接悬挂。
   */
  const signal = runInput.signal;
  try {
    for await (const event of config.provider.streamChat({
      model: config.model,
      messages: modelInput.messages,
      tools: modelInput.tools,
      // v0.21：来自 model.limit.output 的单次输出上限。undefined 时 adapter 不传 max_tokens，
      // 交由上游默认（同时上下文裁剪侧的 reserveForOutput 也回退到内置 20K 预留）。
      maxTokens: config.maxOutputTokens,
      signal,
    })) {
      /**
       * 统一事件分发。
       *
       * handleStreamEvent 只处理 Warpcode 内部的 LlmStreamEvent，不关心底层 SDK chunk。
       * 它会把 text_delta 发给 CLI，把 tool_call_done 收集起来，把 message_done 写入
       * assistantMessage 暂存变量。
       */
      await handleStreamEvent(event, {
        callbacks: runInput.callbacks,
        toolCalls: toolCallsFromEvents,
        runningSession: runInput.runningSession,
        setAssistantMessage(message) {
          assistantMessage = message;
        },
      });

      // v0.19 Case A：累积已 stream 文本，供中断时构造完整 assistant 文本消息。
      if (event.type === "text_delta") {
        accumulatedText += event.text;
      }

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

      // v0.19：用户中断 -> 提前结束流消费（adapter 也应停止 yield）。
      if (signal?.aborted) break;
    }
  } catch (err) {
    // adapter 在 abort 时可能抛 AbortError；signal 已 aborted 则视为正常中断而非错误。
    if (!signal?.aborted) throw err;
  }

  /**
   * v0.19 Case A：message_done 未到达即中断。用已 stream 文本构造完整 assistant
   * 文本消息（无 tool_calls，天然合法）。无 token 输出即中断则不创建消息。
   */
  const abortedMidStream = Boolean(signal?.aborted) && !assistantMessage;
  if (abortedMidStream && accumulatedText) {
    assistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: accumulatedText }],
    };
  }

  /**
   * 正常情况下 provider 会同时发出：
   *
   * - tool_call_done：block-level 事件，便于运行时调度和 UI 展示。
   * - message_done：message-level 事件，携带完整 assistant message。
   *
   * 这里保留 fallback：如果某个 provider 只在 message_done 里放 tool_call，
   * 也可以从完整 message 中提取 tool_call，避免 main loop 对 provider 行为过度敏感。
   *
   * v0.19 Case A（abortedMidStream）：丢弃未完成的 tool_call_done 事件，返回空 toolCalls。
   * 文本消息不含 tool_use，无需配对 result；部分 tool_call 的参数未完整，不可执行。
   */
  const toolCalls = abortedMidStream
    ? []
    : toolCallsFromEvents.length > 0
      ? toolCallsFromEvents
      : assistantMessage
        ? getToolCalls(assistantMessage)
        : [];

  /** afterModelRound 只覆盖正常完成的模型请求；provider error 由 onError Hook 处理。 */
  await runInput.hooks?.afterModelRound?.({
    roundIndex: input.roundIndex,
    toolCallCount: toolCalls.length,
  });

  // 归一化：adapter 在"首个内容 token 到达前被中断"时可能 yield 一条 content: [] 的空
  // message_done（流走 break 而非抛错的竞态）。没有文本也没有 tool_call 的 assistant
  // 消息对 LLM API 非法，统一丢弃，等同"没有产生消息"，上层据此不写入历史。
  if (assistantMessage && !hasAssistantContent(assistantMessage)) {
    assistantMessage = undefined;
  }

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
  /** v0.19：turn 中断信号。abort 后未启动的工具不再执行，合成 cancelled result。 */
  signal?: AbortSignal;
}): Promise<LlmToolResultContent[]> {
  const results: LlmToolResultContent[] = [];

  // 标记本轮是否有 update_todo 调用——Agent 层统一分发 UI 回调，
  // 不让 tool 层感知 UI（保持工具层纯净、可复用）。
  let todoChanged = false;
  /** v0.19 Case B：本轮工具执行期间是否已发生中断。一旦置位，后续工具不再启动。 */
  let aborted = false;

  for (const toolCall of input.toolCalls) {
    if (aborted) {
      // v0.19 Case B：中断后尚未开始执行的工具，绝不启动，直接合成 cancelled result。
      // 每个 tool_use 都必须有配对 tool_result，否则下一轮 API 会 400。
      const cancelled = synthesizeCancelledResult(
        toolCall,
        "[Cancelled by user before execution]",
      );
      results.push(cancelled);
      await input.runningSession?.recordToolResult(cancelled);
      await input.callbacks?.onToolResult?.(cancelled);
      continue;
    }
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

    // v0.19：本轮工具执行后若 turn 已被中断，标记后续工具不再启动。
    // 在途工具已通过 businessContext.signal 收到 abort 并返回真实/终止结果。
    if (input.signal?.aborted) aborted = true;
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
 * v0.19：判断一条 assistant 消息是否含有任何可见 content block（文本或 tool_call）。
 *
 * transcript 铁律：assistant 消息必须带 content 或 tool_calls 之一，否则下一轮请求会被
 * API 以 400 拒绝（"content or tool_calls must be set"）。中断可能发生在"流已建立、
 * 首个内容 token 到达之前"，此时 adapter 仍可能 yield 一条 content: [] 的空 message_done。
 * 写入历史前必须用这个守卫过滤掉，等价于"第一个 token 前中断 = 不创建消息"。
 */
function hasAssistantContent(message: LlmMessage | undefined): boolean {
  if (!message) return false;
  return message.content.some(
    (block) =>
      block.type === "tool_call" ||
      (block.type === "text" && block.text.length > 0),
  );
}

/**
 * v0.19：合成一个 cancelled 类的 tool_result，用于中断时为未执行/未完成的 tool_use
 * 配对，保证 transcript 对 LLM API 合法（每个 tool_use 都有对应 tool_result）。
 */
function synthesizeCancelledResult(
  toolCall: LlmToolCallContent,
  content: string,
): LlmToolResultContent {
  return {
    type: "tool_result",
    toolCallId: toolCall.id,
    content,
    isError: true,
    metadata: { cancelled: true },
  };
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
    throw new WarpcodeError("maxTurns must be a positive integer.");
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
function enhanceContextWithSessionState(
  toolExecutionContext: ToolExecutionContext,
  runningSession: RunningSession | undefined,
): ToolExecutionContext {
  // 没有 runningSession 的场景（如只读子 Agent），直接返回原 context
  if (!runningSession) {
    return toolExecutionContext;
  }

  return {
    ...toolExecutionContext,
    businessContext: {
      ...toolExecutionContext.businessContext,
      sessionState: {
        todos: {
          getTodos: () => runningSession.getTodos(),
          setTodos: (items) => runningSession.setTodos(items),
        },
        // v1.0 MCP：注入 deferred 工具加载状态的窄接口。tool_search 经 markLoaded
        // 把命中工具写进会话集合，下一轮 assembler 据此导出完整 schema。
        mcp: {
          markLoaded: (names) => runningSession.markMcpToolsLoaded(names),
          getLoaded: () => runningSession.getLoadedMcpTools(),
        },
      },
    },
  };
}
