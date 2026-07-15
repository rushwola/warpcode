import { describe, expect, it } from "vitest";

import { injectTodoState } from "../src/working-memory/todo/inject.js";
import { extractTodosFromMessages, isAllCompleted } from "../src/working-memory/todo/extract.js";
import { updateTodoTool } from "../src/working-memory/todo/tool.js";
import type { LlmMessage } from "../src/llm/provider.js";
import type { TodoItem } from "../src/working-memory/todo/types.js";

// ─── helpers ──────────────────────────────────────────────────────────────

function userMsg(text: string): LlmMessage {
  return { role: "user", content: [{ type: "text", text }] };
}

function systemMsg(text: string): LlmMessage {
  return { role: "system", content: [{ type: "text", text }] };
}

function assistantText(text: string): LlmMessage {
  return { role: "assistant", content: [{ type: "text", text }] };
}

function assistantWithTodoToolCall(id: string, items: TodoItem[]): LlmMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "tool_call",
        id,
        name: "update_todo",
        input: { items },
      },
    ],
  };
}

// ─── extractTodosFromMessages ─────────────────────────────────────────────

describe("extractTodosFromMessages", () => {
  it("returns empty array for empty messages", () => {
    expect(extractTodosFromMessages([])).toEqual([]);
  });

  it("returns empty array when no update_todo calls exist", () => {
    const messages: LlmMessage[] = [
      systemMsg("You are a helpful assistant"),
      userMsg("hello"),
      assistantText("hi there"),
    ];
    expect(extractTodosFromMessages(messages)).toEqual([]);
  });

  it("extracts todos from the last update_todo call", () => {
    const todos1: TodoItem[] = [
      { content: "Task A", status: "in_progress", activeForm: "Working on A" },
      { content: "Task B", status: "pending", activeForm: "Working on B" },
    ];
    const todos2: TodoItem[] = [
      { content: "Task A", status: "completed", activeForm: "Working on A" },
      { content: "Task B", status: "in_progress", activeForm: "Working on B" },
      { content: "Task C", status: "pending", activeForm: "Working on C" },
    ];
    const messages: LlmMessage[] = [
      systemMsg("sys"),
      userMsg("do something"),
      assistantWithTodoToolCall("call_1", todos1),
      userMsg("ok"),
      assistantWithTodoToolCall("call_2", todos2),
    ];
    const result = extractTodosFromMessages(messages);
    expect(result).toHaveLength(3);
    expect(result[0].status).toBe("completed");
    expect(result[1].status).toBe("in_progress");
    expect(result[2].content).toBe("Task C");
  });

  it("returns all-completed items (caller decides to clear)", () => {
    const allDone: TodoItem[] = [
      { content: "Task A", status: "completed", activeForm: "Working on A" },
      { content: "Task B", status: "completed", activeForm: "Working on B" },
    ];
    const messages: LlmMessage[] = [
      systemMsg("sys"),
      userMsg("do something"),
      assistantWithTodoToolCall("call_1", allDone),
    ];
    const result = extractTodosFromMessages(messages);
    expect(result).toHaveLength(2);
    expect(isAllCompleted(result)).toBe(true);
  });

  it("ignores invalid items", () => {
    const messages: LlmMessage[] = [
      assistantWithTodoToolCall("call_1", [
        { content: "Valid", status: "pending", activeForm: "Doing valid" },
        { content: "", status: "pending", activeForm: "empty content" },
        "not-an-object" as unknown as TodoItem,
        { content: "Bad status", status: "wrong_status", activeForm: "bad" } as unknown as TodoItem,
      ]),
    ];
    const result = extractTodosFromMessages(messages);
    expect(result).toHaveLength(1);
    expect(result[0].content).toBe("Valid");
  });

  it("scans backwards - picks the latest even if earlier calls exist", () => {
    const early: TodoItem[] = [
      { content: "Early", status: "pending", activeForm: "Doing early" },
    ];
    const late: TodoItem[] = [
      { content: "Late", status: "in_progress", activeForm: "Doing late" },
    ];
    const messages: LlmMessage[] = [
      assistantWithTodoToolCall("call_early", early),
      userMsg("middle"),
      assistantWithTodoToolCall("call_late", late),
    ];
    const result = extractTodosFromMessages(messages);
    expect(result).toHaveLength(1);
    expect(result[0].content).toBe("Late");
  });
});

describe("isAllCompleted", () => {
  it("returns false for empty array", () => {
    expect(isAllCompleted([])).toBe(false);
  });

  it("returns false if any item is pending", () => {
    expect(
      isAllCompleted([
        { content: "A", status: "completed", activeForm: "a" },
        { content: "B", status: "pending", activeForm: "b" },
      ]),
    ).toBe(false);
  });

  it("returns false if any item is in_progress", () => {
    expect(
      isAllCompleted([
        { content: "A", status: "completed", activeForm: "a" },
        { content: "B", status: "in_progress", activeForm: "b" },
      ]),
    ).toBe(false);
  });

  it("returns true when all are completed", () => {
    expect(
      isAllCompleted([
        { content: "A", status: "completed", activeForm: "a" },
        { content: "B", status: "completed", activeForm: "b" },
      ]),
    ).toBe(true);
  });
});

// ─── injectTodoState ──────────────────────────────────────────────────────

describe("injectTodoState", () => {
  it("returns original messages reference when todos is empty", () => {
    const messages: LlmMessage[] = [systemMsg("sys"), userMsg("hi")];
    const result = injectTodoState(messages, []);
    expect(result).toBe(messages);
  });

  it("returns original messages when all todos are completed", () => {
    const messages: LlmMessage[] = [systemMsg("sys"), userMsg("hi")];
    const todos: TodoItem[] = [
      { content: "A", status: "completed", activeForm: "a" },
    ];
    const result = injectTodoState(messages, todos);
    expect(result).toBe(messages);
  });

  it("appends a system message to the end when there are pending todos", () => {
    const sys = systemMsg("You are helpful");
    const user1 = userMsg("first question");
    const asst = assistantText("answer");
    const user2 = userMsg("do a multi-step task");
    const messages: LlmMessage[] = [sys, user1, asst, user2];

    const todos: TodoItem[] = [
      { content: "Step 1", status: "in_progress", activeForm: "Doing step 1" },
      { content: "Step 2", status: "pending", activeForm: "Doing step 2" },
    ];

    const result = injectTodoState(messages, todos);
    expect(result).toHaveLength(5); // 4 original + 1 injected

    // The injected system message should be appended to the end (last item)
    const last = result[result.length - 1];
    expect(last.role).toBe("system");
    expect(last.content.some((b) => b.type === "text" && (b.text as string).includes("Todos"))).toBe(true);
    // All original messages should remain in place (no insertion in middle),
    // preserving assistant(tool_calls) → user(tool_result) pairing
    expect(result[0]).toBe(sys);
    expect(result[1]).toBe(user1);
    expect(result[2]).toBe(asst);
    expect(result[3]).toBe(user2);
  });

  it("appends to end even when no user message exists", () => {
    const messages: LlmMessage[] = [systemMsg("sys")];
    const todos: TodoItem[] = [
      { content: "A", status: "pending", activeForm: "a" },
    ];
    const result = injectTodoState(messages, todos);
    expect(result).toHaveLength(2);
    expect(result[result.length - 1].role).toBe("system");
  });

  it("does not break assistant→tool_result pairing (regression for OpenAI protocol error)", () => {
    // Simulate a message sequence after tool execution:
    // system(prompt) → user(input) → assistant(tool_calls: update_todo, ...) → user(tool_results)
    // The injected todo system message must NOT go between assistant and user(tool_results).
    const sys = systemMsg("You are helpful");
    const userInput = userMsg("build a login form");
    const assistantWithToolCalls: LlmMessage = {
      role: "assistant",
      content: [
        { type: "tool_call", id: "call_1", name: "update_todo", input: { items: [] } },
      ],
    };
    const toolResult: LlmMessage = {
      role: "user",
      content: [
        { type: "tool_result", toolCallId: "call_1", content: "ok" },
      ],
    };
    const messages: LlmMessage[] = [sys, userInput, assistantWithToolCalls, toolResult];

    const todos: TodoItem[] = [
      { content: "Step 1", status: "in_progress", activeForm: "Doing step 1" },
    ];

    const result = injectTodoState(messages, todos);

    // The tool_result must immediately follow the assistant message at the same positions
    // (relative ordering of assistant at index 2 and tool_result at index 3 must be preserved)
    // After append: [sys, userInput, assistantWithToolCalls, toolResult, todoSystem]
    expect(result).toHaveLength(5);
    expect(result[2]).toBe(assistantWithToolCalls);
    expect(result[3]).toBe(toolResult);
    expect(result[4].role).toBe("system");
  });

  it("does not mutate the original array", () => {
    const messages: LlmMessage[] = [systemMsg("sys"), userMsg("hi")];
    const frozen = Object.freeze([...messages]);
    const todos: TodoItem[] = [
      { content: "A", status: "pending", activeForm: "a" },
    ];
    // Should not throw when modifying result
    const result = injectTodoState(messages, todos);
    expect(result).not.toBe(messages);
    expect(messages.length).toBe(2);
    void frozen;
  });

  it("includes checkbox formatting in injected message", () => {
    const messages: LlmMessage[] = [systemMsg("sys"), userMsg("hi")];
    const todos: TodoItem[] = [
      { content: "Done task", status: "completed", activeForm: "doing" },
      { content: "Working task", status: "in_progress", activeForm: "working" },
      { content: "Todo task", status: "pending", activeForm: "todoing" },
    ];
    const result = injectTodoState(messages, todos);
    const injected = result.find(
      (m) => m.role === "system" && m.content.some((b) => b.type === "text" && (b.text as string).includes("Todos")),
    );
    expect(injected).toBeDefined();
    const text = injected!.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("");
    expect(text).toContain("[x]");
    expect(text).toContain("[>]");
    expect(text).toContain("[ ]");
  });
});

// ─── updateTodoTool.run ──────────────────────────────────────────────────

describe("updateTodoTool", () => {
  it("returns error when sessionState is not available", async () => {
    const result = await updateTodoTool.run!(
      { items: [] },
      { workspace: {} as any, readTracker: {} as any },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("session state is not available");
  });

  it("returns error when items is not an array", async () => {
    let stored: TodoItem[] = [];
    const result = await updateTodoTool.run!(
      { items: "not an array" },
      {
        workspace: {} as any,
        readTracker: {} as any,
        sessionState: {
          todos: {
            getTodos: () => stored,
            setTodos: (items) => { stored = items; },
          },
        },
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("items must be an array");
  });

  it("returns error when all items are invalid", async () => {
    let stored: TodoItem[] = [];
    const result = await updateTodoTool.run!(
      { items: [{ content: "", status: "pending", activeForm: "" }] },
      {
        workspace: {} as any,
        readTracker: {} as any,
        sessionState: {
          todos: {
            getTodos: () => stored,
            setTodos: (items) => { stored = items; },
          },
        },
      },
    );
    expect(result.isError).toBe(true);
  });

  it("updates state for valid items (callback is agent-layer responsibility)", async () => {
    // 注意：tool 层不直接触发 UI 回调。UI 事件分发由 Agent 层 executeToolCalls 统一处理，
    // 保持 tool 层纯净、不依赖 UI。tool 的唯一职责是校验输入 + 更新内存 state。
    let stored: TodoItem[] = [];

    const items: TodoItem[] = [
      { content: "Task A", status: "in_progress", activeForm: "Working on A" },
      { content: "Task B", status: "pending", activeForm: "Working on B" },
    ];

    const result = await updateTodoTool.run!(
      { items },
      {
        workspace: {} as any,
        readTracker: {} as any,
        sessionState: {
          todos: {
            getTodos: () => stored,
            setTodos: (newItems) => { stored = newItems; },
          },
        },
      },
    );

    expect(result.isError).not.toBe(true);
    expect(stored).toHaveLength(2);
    expect(stored[0].content).toBe("Task A");
    expect(stored[0].status).toBe("in_progress");
  });

  it("clears state when all items are completed (allDone)", async () => {
    let stored: TodoItem[] = [];

    const items: TodoItem[] = [
      { content: "Task A", status: "completed", activeForm: "Working on A" },
      { content: "Task B", status: "completed", activeForm: "Working on B" },
    ];

    const result = await updateTodoTool.run!(
      { items },
      {
        workspace: {} as any,
        readTracker: {} as any,
        sessionState: {
          todos: {
            getTodos: () => stored,
            setTodos: (newItems) => { stored = newItems; },
          },
        },
      },
    );

    expect(result.isError).not.toBe(true);
    expect(result.content).toContain("All");
    expect(result.content).toContain("completed");
    expect(stored).toHaveLength(0); // cleared by allDone logic
  });

  it("filters invalid items but accepts valid ones with a note", async () => {
    let stored: TodoItem[] = [];

    const result = await updateTodoTool.run!(
      {
        items: [
          { content: "Valid task", status: "pending", activeForm: "Doing valid" },
          { content: "", status: "pending", activeForm: "bad" }, // invalid: empty content
        ],
      },
      {
        workspace: {} as any,
        readTracker: {} as any,
        sessionState: {
          todos: {
            getTodos: () => stored,
            setTodos: (items) => { stored = items; },
          },
        },
      },
    );

    expect(result.isError).not.toBe(true);
    expect(stored).toHaveLength(1);
    expect(stored[0].content).toBe("Valid task");
    expect(result.content).toContain("invalid items were ignored");
  });
});
