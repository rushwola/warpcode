/**
 * TUI 应用状态管理（单流式布局）。
 *
 * 核心变化（vs 旧版三面板）：
 * - 统一 Message 类型取代 ChatMessage + ActivityEntry 两个类型
 * - 工具调用、权限请求、错误通知都作为消息流中的条目
 * - 不再有 ActivityPanel/TodoPanel/PermissionModal 状态
 */

import type {
  AgentUiStatus,
  UiEvent,
} from "../shared/interaction-port.js";
import type { LlmUsage } from "../../runtime/types.js";
import type { TodoItem } from "../../runtime/types.js";
import type { PermissionPrompt, PermissionMode } from "../../runtime/types.js";
import type { AgentStopReason } from "../../runtime/types.js";
import type { HookExecutionResult } from "../../runtime/types.js";

/** 消息类型 */
export type MessageKind = "user" | "assistant" | "tool" | "permission" | "error" | "notice";

/** 统一的消息结构，所有展示内容都是消息流中的一条 */
export interface Message {
  id: string;
  kind: MessageKind;
  /** 文本内容（assistant 消息会被流式追加） */
  content: string;
  // tool 消息字段
  toolName?: string;
  toolStatus?: "running" | "success" | "error";
  toolSummary?: string;
  toolDuration?: number;
  // permission 消息字段
  permissionId?: string;
  permissionPrompt?: PermissionPrompt;
  permissionResolved?: boolean;
  permissionApproved?: boolean;
}

/** Spinner 状态 */
export interface SpinnerState {
  active: boolean;
  /** 当前动作动词，如 "Reading files"、"Thinking" */
  verb: string;
  /** spinner 开始时间（ms），用于计算耗时 */
  startTime: number;
}

/** TUI 完整应用状态 */
export interface TuiAppState {
  /** runtime 状态 */
  status: AgentUiStatus;
  turnCount: number;
  usage: LlmUsage;

  /** 消息流（用户消息、助手回复、工具调用、权限、错误） */
  messages: Message[];

  /** Todo 列表（供 spinner 行摘要显示，不单独渲染面板） */
  todos: TodoItem[];

  /** 技能（供 spinner 行显示） */
  activeSkill: string | null;

  /**
   * v0.16.1：当前权限模式。
   * 为 "plan" 时 spinner 行显示 Plan Mode 指示器；其他模式不显示额外标记。
   */
  currentMode: PermissionMode;

  /** Spinner 动画状态 */
  spinner: SpinnerState;

  /** 滚动偏移：0 = 底部（跟随新消息），>0 = 向上滚动了多少行 */
  scrollOffset: number;

  /** 用户向上滚动时，新消息到达不跳转，累积此计数提示 "N new messages" */
  pendingNewMessages: number;

  /** 是否在底部（新消息自动跟随） */
  stuckToBottom: boolean;

  /** 输入历史（之前发送的消息） */
  inputHistory: string[];

  /** 递增 ID 计数器 */
  seq: number;

  /** assistant 流式消息是否已经开始（下一个 delta 创建新消息 vs 追加） */
  assistantStreaming: boolean;
}

/** 创建初始状态 */
export function createInitialState(params?: {
  turnCount?: number;
  usage?: LlmUsage;
  todos?: TodoItem[];
  activeSkill?: string | null;
  currentMode?: PermissionMode;
  initialMessages?: Message[];
}): TuiAppState {
  return {
    status: "idle",
    turnCount: params?.turnCount ?? 0,
    usage: params?.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    messages: params?.initialMessages ?? [],
    todos: params?.todos ?? [],
    activeSkill: params?.activeSkill ?? null,
    currentMode: params?.currentMode ?? "default",
    spinner: { active: false, verb: "", startTime: 0 },
    scrollOffset: 0,
    pendingNewMessages: 0,
    stuckToBottom: true,
    inputHistory: [],
    seq: 0,
    assistantStreaming: false,
  };
}

function nextId(state: TuiAppState): string {
  return `msg-${++state.seq}`;
}

/**
 * 纯函数：把 UiEvent 应用到当前状态，返回新状态。
 */
export function applyEvent(state: TuiAppState, event: UiEvent): TuiAppState {
  switch (event.type) {
    // ─── 用户消息 ──────────────────────────────────
    case "user_message": {
      const msg: Message = {
        id: nextId(state),
        kind: "user",
        content: event.text,
      };
      // 保存到输入历史
      const history = [...state.inputHistory, event.text];
      return {
        ...state,
        seq: state.seq + 1,
        messages: [...state.messages, msg],
        scrollOffset: 0,
        stuckToBottom: true,
        pendingNewMessages: 0,
        inputHistory: history,
        assistantStreaming: false,
        spinner: { active: true, verb: "Thinking", startTime: Date.now() },
      };
    }

    // ─── assistant 流式文本 ───────────────────────
    case "assistant_text_delta": {
      const msgs = [...state.messages];
      const last = msgs[msgs.length - 1];
      if (last && last.kind === "assistant" && state.assistantStreaming) {
        msgs[msgs.length - 1] = { ...last, content: last.content + event.text };
      } else {
        msgs.push({
          id: nextId(state),
          kind: "assistant",
          content: event.text,
        });
      }
      // 用户不在底部时累积新消息计数
      const pending = state.stuckToBottom ? 0 : state.pendingNewMessages + 1;
      return {
        ...state,
        seq: state.seq + 1,
        messages: msgs,
        assistantStreaming: true,
        scrollOffset: state.stuckToBottom ? 0 : state.scrollOffset,
        pendingNewMessages: pending,
        spinner: { active: true, verb: "Thinking", startTime: state.spinner.startTime || Date.now() },
      };
    }

    case "assistant_message_complete": {
      return { ...state, assistantStreaming: false, spinner: { ...state.spinner, active: false } };
    }

    // ─── 工具调用 ─────────────────────────────────
    case "tool_started": {
      const msg: Message = {
        id: nextId(state),
        kind: "tool",
        content: "",
        toolName: event.name,
        toolStatus: "running",
        toolSummary: event.summary,
      };
      // spinner 显示工具动词
      const verb = getToolVerb(event.name);
      return {
        ...state,
        seq: state.seq + 1,
        messages: [...state.messages, msg],
        spinner: { active: true, verb, startTime: Date.now() },
        scrollOffset: state.stuckToBottom ? 0 : state.scrollOffset,
        pendingNewMessages: state.stuckToBottom ? 0 : state.pendingNewMessages + 1,
      };
    }

    case "tool_succeeded": {
      const messages = state.messages.map((m) =>
        m.kind === "tool" && m.toolName === event.name && m.toolStatus === "running"
          ? {
              ...m,
              toolStatus: "success" as const,
              toolSummary: event.summary || m.toolSummary,
              toolDuration: event.durationMs,
            }
          : m,
      );
      return { ...state, messages };
    }

    case "tool_failed": {
      const messages = state.messages.map((m) =>
        m.kind === "tool" && m.toolName === event.name && m.toolStatus === "running"
          ? {
              ...m,
              toolStatus: "error" as const,
              toolDuration: event.durationMs,
              content: event.error,
            }
          : m,
      );
      return { ...state, messages };
    }

    // ─── Todo 更新 ────────────────────────────────
    case "todo_updated":
      return { ...state, todos: event.items };

    // ─── 权限请求 ─────────────────────────────────
    case "permission_requested": {
      const msg: Message = {
        id: nextId(state),
        kind: "permission",
        content: "",
        permissionId: event.requestId,
        permissionPrompt: event.prompt,
      };
      return {
        ...state,
        seq: state.seq + 1,
        messages: [...state.messages, msg],
        spinner: { active: false, verb: "Waiting for permission", startTime: Date.now() },
        scrollOffset: state.stuckToBottom ? 0 : state.scrollOffset,
      };
    }

    case "permission_resolved": {
      const messages = state.messages.map((m) =>
        m.kind === "permission" && m.permissionId === event.requestId
          ? {
              ...m,
              permissionResolved: true,
              permissionApproved: event.approved,
            }
          : m,
      );
      return {
        ...state,
        messages,
        spinner: { active: true, verb: "Working", startTime: Date.now() },
      };
    }

    // ─── 状态/用量/轮次 ──────────────────────────
    case "status_changed":
      return { ...state, status: event.status };

    case "usage_updated":
      return { ...state, usage: event.usage };

    case "turn_completed":
      return { ...state, turnCount: event.turnCount };

    case "error_occurred": {
      const msg: Message = {
        id: nextId(state),
        kind: "error",
        content: event.message,
      };
      return {
        ...state,
        seq: state.seq + 1,
        messages: [...state.messages, msg],
        spinner: { ...state.spinner, active: false },
      };
    }

    case "context_trimmed": {
      const msg: Message = {
        id: nextId(state),
        kind: "notice",
        content: `Context trimmed: ${event.before} → ${event.after} tokens (${event.trimmed} messages removed)`,
      };
      return {
        ...state,
        seq: state.seq + 1,
        messages: [...state.messages, msg],
      };
    }

    case "skill_loaded":
      return { ...state, activeSkill: event.name };

    case "skill_unloaded":
      return { ...state, activeSkill: null };

    // v0.16.1：权限模式切换。更新 spinner 指示器，并在消息流中插入一条提示，
    // 让用户明确看到“进入/退出 Plan Mode”的状态变化。
    case "mode_changed": {
      const notice: Message =
        event.mode === "plan"
          ? {
              id: nextId(state),
              kind: "notice",
              content: "⏸ Plan Mode — read-only exploration. Exit by approving the plan (/normal to cancel).",
            }
          : state.currentMode === "plan"
            ? {
                id: nextId(state),
                kind: "notice",
                content: "▶ Left Plan Mode — changes are now allowed.",
              }
            : { id: nextId(state), kind: "notice", content: "" };
      const messages = notice.content ? [...state.messages, notice] : state.messages;
      return {
        ...state,
        seq: notice.content ? state.seq + 1 : state.seq,
        currentMode: event.mode,
        messages,
      };
    }

    case "memory_saved": {
      const msg: Message = {
        id: nextId(state),
        kind: "notice",
        content: `💾 Memory saved: ${event.entry.slug} (${event.entry.type})`,
      };
      return {
        ...state,
        seq: state.seq + 1,
        messages: [...state.messages, msg],
      };
    }

    case "hook_executed": {
      // 只展示 rejected/error 的 hook
      if (!event.result.rejected && !event.result.error) return state;
      const msg: Message = {
        id: nextId(state),
        kind: "notice",
        content: `Hook ${event.result.event}: ${event.result.hookName}` +
          (event.result.rejected ? " (rejected)" : "") +
          (event.result.error ? ` — ${event.result.error}` : ""),
      };
      return {
        ...state,
        seq: state.seq + 1,
        messages: [...state.messages, msg],
      };
    }

    default:
      return state;
  }
}

/** 获取工具名对应的动词（spinner 显示用） */
function getToolVerb(toolName: string): string {
  const verbs: Record<string, string> = {
    read_file: "Reading files",
    edit_file: "Editing files",
    write_file: "Writing files",
    list_files: "Listing files",
    glob: "Searching files",
    grep: "Searching",
    bash: "Running command",
    web_search: "Searching web",
    web_fetch: "Fetching URL",
    update_todo: "Updating todos",
    run_subagent: "Running subagent",
    write_memory: "Saving memory",
    skill: "Loading skill",
  };
  return verbs[toolName] ?? "Working";
}

/** 清空消息历史（/clear 命令） */
export function clearMessages(state: TuiAppState): TuiAppState {
  return {
    ...state,
    messages: [],
    scrollOffset: 0,
    pendingNewMessages: 0,
    stuckToBottom: true,
    spinner: { active: false, verb: "", startTime: 0 },
    assistantStreaming: false,
  };
}

/** 滚动聊天区 */
export function scrollChat(state: TuiAppState, delta: number): TuiAppState {
  const newOffset = Math.max(0, state.scrollOffset + delta);
  const stuckToBottom = newOffset === 0;
  return {
    ...state,
    scrollOffset: newOffset,
    stuckToBottom,
    pendingNewMessages: stuckToBottom ? 0 : state.pendingNewMessages,
  };
}

/** 滚回底部 */
export function scrollToBottom(state: TuiAppState): TuiAppState {
  return {
    ...state,
    scrollOffset: 0,
    stuckToBottom: true,
    pendingNewMessages: 0,
  };
}
