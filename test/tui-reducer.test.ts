import { describe, expect, it } from "vitest";
import {
  applyEvent,
  createInitialState,
  clearMessages,
  scrollChat,
  scrollToBottom,
  type Message,
} from "../src/entrypoints/tui/state.js";
import type { LlmUsage } from "../src/runtime/types.js";
import type { UiEvent } from "../src/entrypoints/shared/interaction-port.js";

const emptyUsage: LlmUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

describe("TUI reducer (applyEvent)", () => {
  it("adds user message", () => {
    let state = createInitialState();
    const event: UiEvent = { type: "user_message", text: "hello" };
    state = applyEvent(state, event);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]!.kind).toBe("user");
    expect(state.messages[0]!.content).toBe("hello");
    expect(state.stuckToBottom).toBe(true);
    expect(state.inputHistory).toContain("hello");
  });

  it("appends assistant text deltas", () => {
    let state = createInitialState();
    state = applyEvent(state, { type: "user_message", text: "hi" });
    state = applyEvent(state, { type: "assistant_text_delta", text: "Hello" });
    state = applyEvent(state, { type: "assistant_text_delta", text: " world" });
    const assistantMsgs = state.messages.filter((m) => m.kind === "assistant");
    expect(assistantMsgs).toHaveLength(1);
    expect(assistantMsgs[0]!.content).toBe("Hello world");
  });

  it("creates new assistant message after complete", () => {
    let state = createInitialState();
    state = applyEvent(state, { type: "assistant_text_delta", text: "First" });
    state = applyEvent(state, { type: "assistant_message_complete" });
    state = applyEvent(state, { type: "assistant_text_delta", text: "Second" });
    const assistantMsgs = state.messages.filter((m) => m.kind === "assistant");
    expect(assistantMsgs).toHaveLength(2);
    expect(assistantMsgs[0]!.content).toBe("First");
    expect(assistantMsgs[1]!.content).toBe("Second");
  });

  it("adds tool message on tool_started and updates on success", () => {
    let state = createInitialState();
    state = applyEvent(state, {
      type: "tool_started",
      toolCallId: "tc1",
      name: "read_file",
      summary: "src/foo.ts",
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]!.kind).toBe("tool");
    expect((state.messages[0] as Message).toolStatus).toBe("running");

    state = applyEvent(state, {
      type: "tool_succeeded",
      toolCallId: "tc1",
      name: "read_file",
      summary: "src/foo.ts (3 lines)",
      durationMs: 150,
    });
    const toolMsg = state.messages.find((m) => m.kind === "tool")!;
    expect(toolMsg.toolStatus).toBe("success");
    expect(toolMsg.toolDuration).toBe(150);
  });

  it("updates tool to error on failure", () => {
    let state = createInitialState();
    state = applyEvent(state, {
      type: "tool_started",
      toolCallId: "tc1",
      name: "bash",
      summary: "fail",
    });
    state = applyEvent(state, {
      type: "tool_failed",
      toolCallId: "tc1",
      name: "bash",
      error: "not found",
      durationMs: 50,
    });
    const toolMsg = state.messages.find((m) => m.kind === "tool")!;
    expect(toolMsg.toolStatus).toBe("error");
    expect(toolMsg.content).toBe("not found");
  });

  it("sets and resolves permission message", () => {
    let state = createInitialState();
    state = applyEvent(state, {
      type: "permission_requested",
      requestId: "perm-1",
      prompt: { toolName: "edit_file", message: "Approve?" } as any,
    });
    expect(state.messages.some((m) => m.kind === "permission")).toBe(true);

    state = applyEvent(state, {
      type: "permission_resolved",
      requestId: "perm-1",
      approved: true,
    });
    const perm = state.messages.find((m) => m.kind === "permission")!;
    expect(perm.permissionResolved).toBe(true);
    expect(perm.permissionApproved).toBe(true);
  });

  it("updates usage and turn count", () => {
    let state = createInitialState();
    const usage: LlmUsage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 };
    state = applyEvent(state, { type: "usage_updated", usage });
    expect(state.usage.totalTokens).toBe(150);

    state = applyEvent(state, {
      type: "turn_completed",
      turnCount: 3,
      stopReason: "done",
    });
    expect(state.turnCount).toBe(3);
  });

  it("adds error message on error_occurred", () => {
    let state = createInitialState();
    state = applyEvent(state, { type: "error_occurred", message: "API key invalid" });
    expect(state.messages.some((m) => m.kind === "error" && m.content === "API key invalid")).toBe(true);
  });

  it("scrollChat clamps to >=0", () => {
    let state = createInitialState();
    state = scrollChat(state, 5);
    expect(state.scrollOffset).toBe(5);
    state = scrollChat(state, -10);
    expect(state.scrollOffset).toBe(0);
    expect(state.stuckToBottom).toBe(true);
  });

  it("scrollToBottom resets to bottom", () => {
    let state = createInitialState();
    state = scrollChat(state, 10);
    state = scrollToBottom(state);
    expect(state.scrollOffset).toBe(0);
    expect(state.stuckToBottom).toBe(true);
    expect(state.pendingNewMessages).toBe(0);
  });

  it("clearMessages resets messages", () => {
    let state = createInitialState();
    state = applyEvent(state, { type: "user_message", text: "test" });
    state = applyEvent(state, {
      type: "tool_started",
      toolCallId: "tc1",
      name: "read_file",
      summary: "foo.ts",
    });
    state = clearMessages(state);
    expect(state.messages).toHaveLength(0);
    expect(state.stuckToBottom).toBe(true);
  });

  it("pendingNewMessages accumulates when scrolled up", () => {
    let state = createInitialState();
    state = scrollChat(state, 10); // scroll up
    expect(state.stuckToBottom).toBe(false);

    // New messages while scrolled up should accumulate
    state = applyEvent(state, { type: "assistant_text_delta", text: "New content" });
    expect(state.pendingNewMessages).toBeGreaterThan(0);
  });

  it("updates todos on todo_updated", () => {
    let state = createInitialState();
    state = applyEvent(state, {
      type: "todo_updated",
      items: [{ content: "Task 1", activeForm: "Working", status: "in_progress" }],
    });
    expect(state.todos).toHaveLength(1);
  });

  it("updates active skill", () => {
    let state = createInitialState();
    state = applyEvent(state, { type: "skill_loaded", name: "code-review" });
    expect(state.activeSkill).toBe("code-review");
    state = applyEvent(state, { type: "skill_unloaded" });
    expect(state.activeSkill).toBeNull();
  });
});
