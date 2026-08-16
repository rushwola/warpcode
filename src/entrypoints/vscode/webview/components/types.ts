/**
 * Shared types used across webview UI components.
 *
 * These are the view-model shapes, mirroring the runtime event stream.
 *
 * 消息列表是一条**时间线（timeline）**，按发生顺序排列。
 * 每一项可以是用户消息、助手文本段、或者工具调用。
 * 这样可以正确表示"助手说话 → 调用工具 → 工具返回 → 助手接着说"的时序，
 * 而不是把所有工具调用都堆在消息末尾。
 */

export type ToolStatus = "running" | "succeeded" | "failed";

export type ToolItem = {
  id: string;
  kind: "tool";
  toolCallId: string;
  name: string;
  input: unknown;
  status: ToolStatus;
  output?: string;
  isError?: boolean;
  durationMs?: number;
  /** v1.0 MCP：投影工具的展示元数据（server badge / destructive 红框 / readOnly）。 */
  mcp?: { server: string; normalizedName: string; destructive: boolean; readOnly: boolean };
  /** v1.0 MCP：工具执行进度（server 经 notifications/progress 回推），渲染成进度条/文案。 */
  progress?: unknown;
};

export type UserItem = {
  id: string;
  kind: "user";
  text: string;
  /** 创建时间戳（毫秒），用于显示时间 */
  ts: number;
};

export type AssistantTextItem = {
  id: string;
  kind: "assistant_text";
  text: string;
  /** 这段文本是否已完成（流式输出结束或被工具调用打断） */
  done: boolean;
  /** 创建时间戳（毫秒），用于显示时间 */
  ts: number;
};

/** 时间线上的一项。 */
export type TimelineItem = UserItem | AssistantTextItem | ToolItem;
