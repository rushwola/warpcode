import { describe, expect, it } from "vitest";

import { runAgent } from "../src/agent/run-agent.js";
import type { LlmChatRequest, LlmProvider, LlmStreamEvent } from "../src/llm/provider.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolDefinition } from "../src/tools/types.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const baseMessages = [
  {
    role: "user" as const,
    content: [{ type: "text" as const, text: "hello" }],
  },
];

describe("runAgent", () => {
  it("returns done when the model completes without tool calls", async () => {
    const provider = new MockProvider([
      [
        { type: "text_delta", text: "Hi" },
        {
          type: "message_done",
          message: { role: "assistant", content: [{ type: "text", text: "Hi" }] },
        },
      ],
    ]);
    const registry = new ToolRegistry();

    const result = await runAgent({
      provider,
      model: "test-model",
      messages: baseMessages,
      tools: registry,
      toolExecutor: new ToolExecutor(registry),
      toolContext: { workspace: createWorkspace(process.cwd()) },
    });

    expect(result.stopReason).toBe("done");
    expect(result.turnCount).toBe(1);
    expect(result.messages).toHaveLength(2);
  });

  it("executes a tool call and feeds the result back to the model", async () => {
    const provider = new MockProvider([
      [
        {
          type: "tool_call_done",
          toolCall: {
            type: "tool_call",
            id: "call_1",
            name: "echo",
            input: { value: "hello" },
          },
        },
        {
          type: "message_done",
          message: {
            role: "assistant",
            content: [
              { type: "tool_call", id: "call_1", name: "echo", input: { value: "hello" } },
            ],
          },
        },
      ],
      [
        { type: "text_delta", text: "done" },
        {
          type: "message_done",
          message: { role: "assistant", content: [{ type: "text", text: "done" }] },
        },
      ],
    ]);
    const registry = new ToolRegistry();
    registry.register(echoTool);

    const result = await runAgent({
      provider,
      model: "test-model",
      messages: baseMessages,
      tools: registry,
      toolExecutor: new ToolExecutor(registry),
      toolContext: { workspace: createWorkspace(process.cwd()) },
    });

    expect(result.stopReason).toBe("done");
    expect(result.turnCount).toBe(2);
    expect(result.messages.at(-2)).toEqual({
      role: "user",
      content: [{ type: "tool_result", toolCallId: "call_1", content: "hello", isError: undefined }],
    });
  });

  it("stops when maxTurns is reached", async () => {
    const repeatingToolCall = [
      {
        type: "tool_call_done" as const,
        toolCall: {
          type: "tool_call" as const,
          id: "call_1",
          name: "echo",
          input: { value: "again" },
        },
      },
      {
        type: "message_done" as const,
        message: {
          role: "assistant" as const,
          content: [{ type: "tool_call" as const, id: "call_1", name: "echo", input: { value: "again" } }],
        },
      },
    ];
    const provider = new MockProvider([repeatingToolCall, repeatingToolCall]);
    const registry = new ToolRegistry();
    registry.register(echoTool);

    const result = await runAgent({
      provider,
      model: "test-model",
      messages: baseMessages,
      tools: registry,
      toolExecutor: new ToolExecutor(registry),
      toolContext: { workspace: createWorkspace(process.cwd()) },
      maxTurns: 2,
    });

    expect(result.stopReason).toBe("max_turns");
    expect(result.turnCount).toBe(2);
  });
});

class MockProvider implements LlmProvider {
  readonly id = "custom" as const;
  readonly requests: LlmChatRequest[] = [];

  constructor(private readonly turns: LlmStreamEvent[][]) {}

  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    this.requests.push(request);
    const nextTurn = this.turns.shift() ?? [];

    for (const event of nextTurn) {
      yield event;
    }
  }
}

const echoTool: ToolDefinition<{ value: string }> = {
  name: "echo",
  description: "Echo a value.",
  inputSchema: {
    type: "object",
    properties: {
      value: { type: "string" },
    },
    required: ["value"],
    additionalProperties: false,
  },
  isReadOnly: true,
  isConcurrencySafe: true,
  async run(input) {
    return { content: input.value };
  },
};
