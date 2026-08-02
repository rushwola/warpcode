/**
 * Shared types used across webview UI components.
 *
 * These are the view-model shapes, mirroring but simpler than the runtime
 * event payloads (e.g. tool results accumulate into ToolInvocation).
 */

export type ToolStatus = "running" | "succeeded" | "failed";

export type ToolInvocation = {
  toolCallId: string;
  name: string;
  input: unknown;
  status: ToolStatus;
  output?: string;
  isError?: boolean;
  durationMs?: number;
};

export type ChatMessage =
  | { id: string; role: "user"; text: string }
  | {
      id: string;
      role: "assistant";
      text: string;
      done: boolean;
      tools: ToolInvocation[];
    };
