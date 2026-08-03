/**
 * Agent Runtime 对外契约层类型定义。
 *
 * 本文件定义交互入口（CLI/Web/TUI/IDE）和 harness 内核之间的唯一接口。
 * 所有入口只依赖这些类型和 AgentRuntime 类，不直接 import 任何内部模块。
 */

import type {
  LlmToolCallContent,
  LlmToolResultContent,
  LlmUsage,
  LlmMessage,
  LlmContentBlock,
} from "../llm/provider.js";
import type { PrepareForInferenceResult } from "../working-memory/context.js";
import type { TodoItem } from "../working-memory/todo/types.js";
import type { PermissionMode, PermissionPrompt } from "../permissions/types.js";
import type { LoadedProjectInstructions } from "../memory/instructions/types.js";
import type { AgentStopReason } from "../agent/run-agent.js";
import type { HookExecutionResult } from "../hooks/types.js";
import type { MemoryEntry, LoadedMemory } from "../memory/episodic/types.js";
import type { SessionMetadata } from "../persistence/session-metadata.js";
import type { SessionLogEvent } from "../persistence/session-log.js";

// Re-export 事件系统共享的数据类型，供 entrypoints 层使用。
// entrypoints/ 只应该依赖 runtime/，不直接 import agent/llm/permissions 等核心模块。
export type {
  LlmToolCallContent,
  LlmToolResultContent,
  LlmUsage,
  LlmMessage,
  LlmContentBlock,
  PrepareForInferenceResult,
  TodoItem,
  PermissionPrompt,
  PermissionMode,
  AgentStopReason,
  HookExecutionResult,
  MemoryEntry,
  LoadedProjectInstructions,
  LoadedMemory,
  SessionMetadata,
  SessionLogEvent,
};

/**
 * Runtime 对外公开的事件 map。
 *
 * 使用 discriminated 事件名 + 元组参数，配合 TypedEventEmitter 实现类型安全的事件订阅。
 * 所有事件都是"内核通知外部"的单向通知，外部通过事件参数获取数据、通过句柄应答。
 *
 * extends Record<string, unknown[]> 是为了满足 TypedEventEmitter 的泛型约束。
 */
export interface RuntimeEvents extends Record<string, unknown[]> {
  /** 模型流式输出文本增量（用于实时展示回复） */
  textDelta: [text: string];

  /** 模型请求了一个工具调用（展示工具名和参数） */
  toolCall: [toolCall: LlmToolCallContent];

  /** 工具执行完成（展示成功/失败和输出） */
  toolResult: [toolResult: LlmToolResultContent];

  /** 一次模型请求完成后的 token 用量统计 */
  usage: [usage: LlmUsage];

  /**
   * 上下文被裁剪（早期消息被丢弃以适应 context window）。
   * result.wasTrimmed 为 true 时才需要提示用户。
   */
  contextTrimmed: [result: PrepareForInferenceResult];

  /** Todo 状态更新（模型调用 update_todo 后触发） */
  todoUpdated: [items: TodoItem[]];

  /** v0.12：write_memory 成功提交后触发，UI 层可展示保存路径。 */
  memoryWritten: [entry: import("../memory/episodic/types.js").MemoryEntry];

  /**
   * 需要用户确认权限。
   * - request 包含提示信息（toolName/message/diff/command 等）
   * - response 提供 approve()/deny() 句柄，UI 层根据用户选择调用
   *
   * 这是 runtime 和 UI 之间解耦权限流程的关键：runtime 不关心
   * 是用 readline 询问、模态框、还是自动批准——UI 层决定交互方式。
   */
  permissionRequested: [
    request: PermissionPrompt,
    response: { approve(): void; deny(): void },
  ];

  /**
   * 一条用户消息处理完成（agent 回答完毕或达到 max turns/出错）。
   * 此时 runtime 已准备好接收下一条用户输入。
   */
  turnComplete: [
    result: { stopReason: AgentStopReason; turnCount: number; providerError?: string },
  ];

  /** provider 错误（模型服务返回错误、网络问题等）。在 turnComplete 之前触发。 */
  error: [message: string];

  /** v0.13：技能加载成功，事件名是加载结果。 */
  skillLoaded: [name: string];

  /** v0.13：技能卸载（当前活跃技能变为无）。 */
  skillUnloaded: [];

  /** v0.14：单个 Hook 执行完成；用于 CLI/TUI 观察，不参与内核控制流。 */
  hookExecuted: [result: HookExecutionResult];

  /**
   * v0.16.1：权限模式切换（进入/退出 Plan Mode）。
   *
   * 触发来源包括 /plan、/normal 斜杠命令、enter_plan_mode/exit_plan_mode 工具。
   * UI 层据此更新状态栏指示器；reason 标记来源（user_command / tool_call / plan_approved）。
   */
  modeChanged: [mode: PermissionMode, previous: PermissionMode, reason: string];
}

/**
 * createRuntime 工厂的配置选项。
 */
export type CreateRuntimeOptions = {
  /** 工作区根目录（默认 process.cwd()） */
  cwd?: string;
  /** 新会话名称（可选） */
  sessionName?: string;
  /** 恢复已有会话的 ID（指定此参数时走 resume 流程） */
  resumeSessionId?: string;
};

/**
 * 会话准备结果（内部类型，从 session/manager 透传）。
 * 不对外暴露，仅在 createRuntime 和 AgentRuntime 构造函数之间传递。
 */
export interface SessionPreparationResult {
  runningSession: import("../session/running-session.js").RunningSession;
  initialMessages: LlmMessage[];
  /** v0.16.1：resume 时恢复的权限模式（无模式切换事件时为 undefined）。 */
  restoredMode?: PermissionMode;
}
