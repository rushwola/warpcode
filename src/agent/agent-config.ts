import type {
  LlmMessage,
  LlmProvider,
  LlmToolCallContent,
  LlmToolResultContent,
  LlmUsage,
} from "../llm/provider.js";
import type { RunningSession } from "../session/running-session.js";
import type { ToolExecutor } from "../tools/executor.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ToolExecutionContext } from "../tools/types.js";
import type { PrepareForInferenceResult } from "../working-memory/context.js";
import type { TodoItem } from "../working-memory/todo/types.js";

/**
 * 一个 Agent 相对稳定的组成。
 *
 * 主 Agent 和子 Agent 共用同一个 ReAct 循环，但可以拥有不同的模型、工具集、
 * ToolExecutor 和轮数限制。这里保存已经组装完成的能力，不重复暴露 PermissionGate、
 * Workspace 或 ReadTracker 等原材料，避免同一能力出现两份不一致的真值来源。
 */
export type AgentConfig = {
  /** 与具体模型 SDK 无关的 provider 抽象。 */
  provider: LlmProvider;
  /** 当前 Agent 使用的模型名。 */
  model: string;
  /** 当前 Agent 对模型暴露的工具集合。 */
  tools: ToolRegistry;
  /** 当前 Agent 的工具执行入口，内部已经绑定 PermissionGate。 */
  toolExecutor: ToolExecutor;
  /** 最大 model round 数；缺省时由共享循环使用默认上限。 */
  maxTurns?: number;
  /**
   * 每轮取得最新静态 system prompt。
   *
   * 主 Agent 用它支持 Skill 在同一次任务内热更新；system prompt 固定的子 Agent
   * 可以省略，继续使用 messages 中的第一条 system 消息。
   */
  getStaticSystemPrompt?: () => LlmMessage;
};

/**
 * 一个 Agent 某一次运行的动态输入。
 *
 * 同一个 AgentConfig 可以配合不同 messages 多次运行。ToolExecutionContext 放在这里，
 * 因为主 Runtime 每次用户消息都会重建权限应答桥和 beforeToolCall Hook；子 Agent
 * 也需要为每次独立运行创建自己的 ReadTracker 和安全兜底。
 */
export type AgentRunInput = {
  /** 本次运行开始时的完整消息，第一条通常是静态 system prompt。 */
  messages: LlmMessage[];
  /** 工具业务上下文、权限应答桥和工具 Hook。 */
  toolExecutionContext: ToolExecutionContext;
  /** 可选持久化会话；只读子 Agent 不传。 */
  runningSession?: RunningSession;
  /** 外层观察本次执行的回调。 */
  callbacks?: RunAgentCallbacks;
  /** 生命周期 Hook 窄接口。 */
  hooks?: RunAgentHooks;
  /**
   * v0.19：本次运行的中断信号。
   *
   * 用户发起中断（Stop / 中断重发）时，runtime 把当前 turn 的 AbortSignal 透传到这里。
   * runAgent 在每轮开头与模型流消费中检测 signal.aborted，提前退出并修复 transcript
   * （见 design v0.19 §7）。signal 也经 toolExecutionContext.businessContext.signal
   * 流到各工具。
   */
  signal?: AbortSignal;
};

/** Agent loop 对外暴露的运行时事件回调。 */
export type RunAgentCallbacks = {
  /** 模型文本增量，用于终端实时输出。 */
  onTextDelta?: (text: string) => void | Promise<void>;
  /** provider 已经拼装完成的工具调用请求。 */
  onToolCall?: (toolCall: LlmToolCallContent) => void | Promise<void>;
  /** ToolExecutor 执行后的工具结果。 */
  onToolResult?: (toolResult: LlmToolResultContent) => void | Promise<void>;
  /** 模型请求完成后的 token 用量统计。 */
  onUsage?: (usage: LlmUsage) => void | Promise<void>;
  /** Context Manager 完成后的裁剪元信息。 */
  onContextPrepared?: (result: PrepareForInferenceResult) => void | Promise<void>;
  /** Todo 状态更新。 */
  onTodoUpdated?: (items: TodoItem[]) => void | Promise<void>;
};

/** Agent loop 生命周期 Hook 的窄接口。 */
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
