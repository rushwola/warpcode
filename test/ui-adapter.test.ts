import { describe, expect, it, vi, beforeEach } from "vitest";
import { RuntimeToUiAdapter } from "../src/entrypoints/shared/ui-adapter.js";
import type {
  InteractionPort,
  UiEvent,
  UserInputEvent,
} from "../src/entrypoints/shared/interaction-port.js";
import type { AgentRuntime } from "../src/runtime/agent-runtime.js";
import { TypedEventEmitter } from "../src/runtime/typed-emitter.js";
import type { RuntimeEvents } from "../src/runtime/types.js";
import type { LlmToolCallContent, LlmToolResultContent, LlmUsage } from "../src/llm/provider.js";
import type { TodoItem } from "../src/working-memory/todo/types.js";
import type { PermissionPrompt } from "../src/permissions/types.js";
import type { MemoryEntry } from "../src/memory/episodic/types.js";
import type { HookExecutionResult } from "../src/hooks/types.js";

/**
 * 假 InteractionPort 实现：收集 emit 的事件，手动注入 input 事件。
 */
class FakePort implements InteractionPort {
  readonly emitted: UiEvent[] = [];
  private inputQueue: UserInputEvent[] = [];
  private inputResolvers: Array<
    (result: IteratorResult<UserInputEvent>) => void
  > = [];
  private closed = false;

  readonly input: AsyncIterable<UserInputEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (this.inputQueue.length > 0) {
          return Promise.resolve({
            value: this.inputQueue.shift()!,
            done: false,
          });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => {
          this.inputResolvers.push(resolve);
        });
      },
    }),
  };

  emit(event: UiEvent): void {
    this.emitted.push(event);
  }

  /** 测试用：推入一个用户输入事件 */
  pushInput(event: UserInputEvent): void {
    if (this.inputResolvers.length > 0) {
      this.inputResolvers.shift()!({ value: event, done: false });
    } else {
      this.inputQueue.push(event);
    }
  }

  /** 测试用：结束输入流 */
  endInput(): void {
    this.closed = true;
    for (const r of this.inputResolvers) {
      r({ value: undefined, done: true });
    }
    this.inputResolvers = [];
  }

  async close(): Promise<void> {
    this.endInput();
  }

  /** 测试用：获取最后发出的指定类型事件 */
  lastEvent<T extends UiEvent["type"]>(
    type: T,
  ): Extract<UiEvent, { type: T }> | undefined {
    for (let i = this.emitted.length - 1; i >= 0; i--) {
      if (this.emitted[i]!.type === type) {
        return this.emitted[i] as Extract<UiEvent, { type: T }>;
      }
    }
    return undefined;
  }

  /** 测试用：获取所有指定类型的事件 */
  eventsOfType<T extends UiEvent["type"]>(
    type: T,
  ): Array<Extract<UiEvent, { type: T }>> {
    return this.emitted.filter(
      (e): e is Extract<UiEvent, { type: T }> => e.type === type,
    );
  }
}

/** 创建 mock AgentRuntime */
function createMockRuntime() {
  const events = new TypedEventEmitter<RuntimeEvents>();
  const sendUserMessage = vi.fn().mockResolvedValue(undefined);
  const clearHistory = vi.fn();
  const loadSkill = vi.fn().mockResolvedValue(undefined);
  const unloadSkill = vi.fn();
  const getSkills = vi.fn().mockReturnValue([]);
  const close = vi.fn().mockResolvedValue(undefined);

  const runtime = {
    events,
    sendUserMessage,
    clearHistory,
    loadSkill,
    unloadSkill,
    getSkills,
    close,
  } as unknown as AgentRuntime;

  return { runtime, sendUserMessage, clearHistory, loadSkill, unloadSkill, getSkills };
}

/**
 * 启动 adapter，返回停止函数。
 * 不 await start()（它会阻塞），而是在测试结束时调用 stop() 和 endInput()。
 */
function startAdapter(adapter: RuntimeToUiAdapter, port: FakePort): Promise<void> {
  const p = adapter.start();
  // 不 await，让事件监听器绑定后立即返回
  return p;
}

describe("RuntimeToUiAdapter", () => {
  let port: FakePort;
  let adapter: RuntimeToUiAdapter;
  let mocks: ReturnType<typeof createMockRuntime>;

  beforeEach(() => {
    port = new FakePort();
    mocks = createMockRuntime();
    adapter = new RuntimeToUiAdapter(mocks.runtime, port);
  });

  it("maps textDelta to assistant_text_delta", async () => {
    const startPromise = startAdapter(adapter, port);
    mocks.runtime.events.emit("textDelta", "Hello");
    // 让 microtask 队列处理
    await new Promise((r) => setTimeout(r, 0));
    adapter.stop();
    port.endInput();
    await startPromise;

    const deltaEvent = port.lastEvent("assistant_text_delta");
    expect(deltaEvent).toBeDefined();
    if (deltaEvent?.type === "assistant_text_delta") {
      expect(deltaEvent.text).toBe("Hello");
    }
  });

  it("maps toolCall → tool_started and toolResult → tool_succeeded with timing", async () => {
    vi.useFakeTimers();
    const startTime = new Date("2024-01-01T00:00:00.000Z").getTime();
    vi.setSystemTime(startTime);

    const startPromise = startAdapter(adapter, port);

    const toolCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-1",
      name: "read_file",
      input: { path: "src/foo.ts" },
    };
    mocks.runtime.events.emit("toolCall", toolCall);

    vi.setSystemTime(startTime + 150); // +150ms

    const toolResult: LlmToolResultContent = {
      type: "tool_result",
      toolCallId: "tc-1",
      content: "line1\nline2\nline3",
      isError: false,
      metadata: { path: "src/foo.ts" },
    };
    mocks.runtime.events.emit("toolResult", toolResult);

    await vi.advanceTimersByTimeAsync(0);

    adapter.stop();
    port.endInput();
    vi.useRealTimers();
    await startPromise;

    const started = port.lastEvent("tool_started");
    expect(started?.type === "tool_started" && started.name).toBe("read_file");

    const succeeded = port.lastEvent("tool_succeeded");
    expect(succeeded?.type === "tool_succeeded" && succeeded.name).toBe("read_file");
    if (succeeded?.type === "tool_succeeded") {
      expect(succeeded.durationMs).toBe(150);
    }
  });

  it("maps failed tool result to tool_failed", async () => {
    const startPromise = startAdapter(adapter, port);

    mocks.runtime.events.emit("toolCall", {
      type: "tool_call",
      id: "tc-err",
      name: "bash",
      input: { command: "fail" },
    });
    mocks.runtime.events.emit("toolResult", {
      type: "tool_result",
      toolCallId: "tc-err",
      content: "Command not found",
      isError: true,
    });

    await new Promise((r) => setTimeout(r, 0));
    adapter.stop();
    port.endInput();
    await startPromise;

    const failed = port.lastEvent("tool_failed");
    expect(failed?.type === "tool_failed").toBe(true);
    if (failed?.type === "tool_failed") {
      expect(failed.name).toBe("bash");
      expect(failed.error).toBe("Command not found");
    }
  });

  it("handles permissionRequested with response callbacks", async () => {
    const startPromise = startAdapter(adapter, port);

    let approveCalled = false;
    const prompt: PermissionPrompt = {
      toolName: "edit_file",
      message: "Approve?",
    };

    mocks.runtime.events.emit("permissionRequested", prompt, {
      approve: () => { approveCalled = true; },
      deny: () => {},
    });

    await new Promise((r) => setTimeout(r, 0));

    const permEvent = port.lastEvent("permission_requested");
    expect(permEvent?.type === "permission_requested").toBe(true);
    if (permEvent?.type === "permission_requested") {
      port.pushInput({
        type: "permission_response",
        requestId: permEvent.requestId,
        approved: true,
      });
    }

    await new Promise((r) => setTimeout(r, 0));

    expect(approveCalled).toBe(true);

    adapter.stop();
    port.endInput();
    await startPromise;
  });

  it("consumes user_message input and calls runtime.sendUserMessage", async () => {
    port.pushInput({ type: "user_message", text: "Hello" });

    const startPromise = adapter.start();

    // 让 sendUserMessage 的 promise resolve
    await new Promise((r) => setTimeout(r, 0));
    port.endInput();
    await startPromise;

    expect(mocks.sendUserMessage).toHaveBeenCalledWith("Hello");

    const userEvent = port.lastEvent("user_message");
    expect(userEvent?.type === "user_message" && userEvent.text).toBe("Hello");
  });

  it("maps todoUpdated to todo_updated", async () => {
    const startPromise = startAdapter(adapter, port);
    const todos: TodoItem[] = [
      { content: "Task", activeForm: "Working", status: "in_progress" },
    ];
    mocks.runtime.events.emit("todoUpdated", todos);
    await new Promise((r) => setTimeout(r, 0));
    adapter.stop();
    port.endInput();
    await startPromise;

    const todoEvent = port.lastEvent("todo_updated");
    expect(todoEvent?.type === "todo_updated" && todoEvent.items).toEqual(todos);
  });

  it("maps usage to usage_updated", async () => {
    const startPromise = startAdapter(adapter, port);
    const usage: LlmUsage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 };
    mocks.runtime.events.emit("usage", usage);
    await new Promise((r) => setTimeout(r, 0));
    adapter.stop();
    port.endInput();
    await startPromise;

    const usageEvent = port.lastEvent("usage_updated");
    expect(usageEvent?.type === "usage_updated" && usageEvent.usage).toEqual(usage);
  });

  it("maps turnComplete to turn_completed + assistant_message_complete", async () => {
    const startPromise = startAdapter(adapter, port);
    mocks.runtime.events.emit("turnComplete", { stopReason: "done", turnCount: 3 });
    await new Promise((r) => setTimeout(r, 0));
    adapter.stop();
    port.endInput();
    await startPromise;

    const turnEvent = port.lastEvent("turn_completed");
    expect(turnEvent?.type === "turn_completed" && turnEvent.turnCount).toBe(3);
    expect(port.eventsOfType("assistant_message_complete").length).toBeGreaterThan(0);
    // v0.19：status 不再从 turnComplete 推导（统一由 statusChanged 广播）。
  });

  it("maps error to error_occurred", async () => {
    const startPromise = startAdapter(adapter, port);
    mocks.runtime.events.emit("error", "Something broke");
    await new Promise((r) => setTimeout(r, 0));
    adapter.stop();
    port.endInput();
    await startPromise;

    const errEvent = port.lastEvent("error_occurred");
    expect(errEvent?.type === "error_occurred" && errEvent.message).toBe("Something broke");
    // v0.19：status 不再从 error 推导（统一由 statusChanged 广播）。
  });

  it("v0.19: maps statusChanged to status_changed (single source of truth)", async () => {
    const startPromise = startAdapter(adapter, port);
    mocks.runtime.events.emit("statusChanged", "running");
    mocks.runtime.events.emit("statusChanged", "waiting_permission");
    mocks.runtime.events.emit("statusChanged", "idle");
    await new Promise((r) => setTimeout(r, 0));
    adapter.stop();
    port.endInput();
    await startPromise;

    const statusEvents = port.eventsOfType("status_changed");
    expect(statusEvents.length).toBe(3);
    expect(
      statusEvents.every((e) => e.type === "status_changed"),
    ).toBe(true);
    const statuses = statusEvents.map((e) =>
      e.type === "status_changed" ? e.status : null,
    );
    expect(statuses).toEqual(["running", "waiting_permission", "idle"]);
  });

  it("maps skillLoaded/skillUnloaded to skill_loaded/skill_unloaded", async () => {
    const startPromise = startAdapter(adapter, port);
    mocks.runtime.events.emit("skillLoaded", "code-review");
    mocks.runtime.events.emit("skillUnloaded");
    await new Promise((r) => setTimeout(r, 0));
    adapter.stop();
    port.endInput();
    await startPromise;

    const loaded = port.lastEvent("skill_loaded");
    expect(loaded?.type === "skill_loaded" && loaded.name).toBe("code-review");
    expect(port.eventsOfType("skill_unloaded").length).toBeGreaterThan(0);
  });

  it("maps memoryWritten event to memory_saved", async () => {
    const startPromise = startAdapter(adapter, port);
    const entry: MemoryEntry = {
      path: "/test.md",
      type: "project",
      slug: "test",
      createdAt: "2024-01-01",
      updatedAt: "2024-01-01",
      content: "test content",
      why: "test",
      truncated: false,
    };
    mocks.runtime.events.emit("memoryWritten", entry);
    await new Promise((r) => setTimeout(r, 0));
    adapter.stop();
    port.endInput();
    await startPromise;

    const memEvent = port.lastEvent("memory_saved");
    expect(memEvent?.type === "memory_saved" && memEvent.entry.slug).toBe("test");
  });

  it("handles command: clear", async () => {
    port.pushInput({ type: "command", command: "clear" });

    const startPromise = adapter.start();
    await new Promise((r) => setTimeout(r, 0));
    port.endInput();
    await startPromise;

    expect(mocks.clearHistory).toHaveBeenCalled();
  });

  it("handles command: skill_list by emitting assistant_text_delta", async () => {
    mocks.getSkills.mockReturnValue([
      {
        name: "review",
        description: "Code review",
        source: "built-in" as const,
        userInvocable: true,
        active: false,
      },
    ]);

    port.pushInput({ type: "command", command: "skill_list" });

    const startPromise = adapter.start();
    await new Promise((r) => setTimeout(r, 0));
    port.endInput();
    await startPromise;

    const delta = port.lastEvent("assistant_text_delta");
    expect(delta?.type === "assistant_text_delta").toBe(true);
    if (delta?.type === "assistant_text_delta") {
      expect(delta.text).toContain("review");
    }
  });

  it("catches sendUserMessage errors and emits error_occurred", async () => {
    mocks.sendUserMessage.mockRejectedValueOnce(new Error("API error"));
    port.pushInput({ type: "user_message", text: "test" });

    const startPromise = adapter.start();
    await new Promise((r) => setTimeout(r, 0));
    port.endInput();
    await startPromise;

    const errEvent = port.lastEvent("error_occurred");
    expect(errEvent?.type === "error_occurred").toBe(true);
  });
});
