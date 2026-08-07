/**
 * 入口交互端口类型定义。
 *
 * v0.16 TUI 引入的交互抽象层：
 * - UiEvent：runtime → 入口的展示语义事件（"用户该看到什么"）
 * - UserInputEvent：入口 → runtime 的用户输入事件
 * - InteractionPort：窄接口，CLI/TUI/Web/IDE 各自实现
 *
 * 与已有事件层的关系：
 * - SessionLogEvent：持久化/回放用，写入 JSONL
 * - RuntimeEvents：runtime 内部回调桥（含 LLM 原始结构）
 * - UiEvent：展示语义，不暴露 LLM 内部格式，UI 层直接消费
 *
 * 三层显式分离，互不耦合。
 */

// 只依赖 runtime 契约层，不直接 import agent/llm/permissions 等核心模块。
// 共享数据类型由 runtime/types.ts re-export。
import type {
  AgentStopReason,
  LlmUsage,
  TodoItem,
  PermissionPrompt,
  PermissionMode,
  HookExecutionResult,
  MemoryEntry,
  TurnStatus,
} from "../../runtime/types.js";

/**
 * runtime 状态，用于 status line 展示。
 *
 * v0.19：与 runtime 的 TurnStatus 完全一致（idle/running/waiting_permission/aborting/error）。
 * 原先的 thinking/tooling 已统一收敛为 running，status 由 runtime statusChanged 单点广播。
 */
export type AgentUiStatus = TurnStatus;

/**
 * UI 展示事件：入口层消费这些事件来渲染界面。
 *
 * UiEvent 是纯展示语义：它描述"用户该看到什么"，而不是"内部发生了什么"。
 * 区别于 SessionLogEvent（持久化/replay）和 RuntimeEvents（内部回调桥）。
 */
export type UiEvent =
  // ─── 对话展示 ─────────────────────────────────────
  | { type: "user_message"; text: string }
  | { type: "assistant_text_delta"; text: string }
  | { type: "assistant_message_complete" }

  // ─── 工具调用展示 ─────────────────────────────────
  | {
      type: "tool_started";
      toolCallId: string;
      name: string;
      summary: string;
    }
  | {
      type: "tool_succeeded";
      toolCallId: string;
      name: string;
      summary: string;
      durationMs: number;
    }
  | {
      type: "tool_failed";
      toolCallId: string;
      name: string;
      error: string;
      durationMs: number;
    }

  // ─── Todo 展示 ────────────────────────────────────
  | { type: "todo_updated"; items: TodoItem[] }

  // ─── 权限确认 ─────────────────────────────────────
  | {
      type: "permission_requested";
      requestId: string;
      prompt: PermissionPrompt;
    }
  | { type: "permission_resolved"; requestId: string; approved: boolean }

  // ─── 状态展示 ─────────────────────────────────────
  | { type: "status_changed"; status: AgentUiStatus }
  | { type: "usage_updated"; usage: LlmUsage }
  | {
      type: "turn_completed";
      turnCount: number;
      stopReason: AgentStopReason;
    }
  | { type: "error_occurred"; message: string }
  | {
      type: "context_trimmed";
      before: number;
      after: number;
      trimmed: number;
    }

  // ─── 技能/记忆/钩子展示 ───────────────────────────
  | { type: "skill_loaded"; name: string }
  | { type: "skill_unloaded" }
  | { type: "memory_saved"; entry: MemoryEntry }
  | { type: "hook_executed"; result: HookExecutionResult }

  // ─── v0.16.1 Plan Mode：权限模式切换 ─────────────
  | { type: "mode_changed"; mode: PermissionMode };

/**
 * 用户输入事件：入口层产生，runtime 消费。
 *
 * 覆盖：文本输入、权限应答、斜杠命令、技能操作、中断。
 */
export type UserInputEvent =
  | { type: "user_message"; text: string }
  | { type: "permission_response"; requestId: string; approved: boolean }
  | {
      type: "command";
      command: "clear" | "exit" | "skill_list" | "skill_unload";
    }
  | { type: "load_skill"; name: string }
  | { type: "set_mode"; mode: PermissionMode }
  | { type: "interrupt" };

/**
 * 入口交互端口。
 *
 * CLI/TUI/Web/IDE 等入口实现此接口，runtime 通过它与用户交互。
 * runtime 只依赖这个接口，不直接引用 readline/Ink/WebSocket 等具体 IO。
 */
export interface InteractionPort {
  /** 用户输入事件流（runtime 用 for-await 消费）。 */
  readonly input: AsyncIterable<UserInputEvent>;

  /** 向入口发送 UI 展示事件。 */
  emit(event: UiEvent): void;

  /** 关闭入口，释放资源（终端恢复、socket 关闭等）。 */
  close(): Promise<void>;
}
