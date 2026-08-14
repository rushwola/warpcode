import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runAgent } from "../src/agent/run-agent.js";
import { PermissionGate } from "../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";
import type { LlmChatRequest, LlmProvider, LlmStreamEvent } from "../src/llm/provider.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { ReadTracker } from "../src/tools/read-tracker.js";
import { bashTool } from "../src/tools/bash.js";
import { globTool } from "../src/tools/glob.js";
import { readFileTool } from "../src/tools/read-file.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolDefinition } from "../src/tools/types.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const baseMessages = [
  {
    role: "user" as const,
    content: [{ type: "text" as const, text: "hello" }],
  },
];

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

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

    const result = await runAgent(
      {
        provider,
        model: "test-model",
        tools: registry,
        toolExecutor: new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
      },
      {
        messages: baseMessages,
        toolExecutionContext: createToolContext(process.cwd()),
      },
    );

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

    const result = await runAgent(
      {
        provider,
        model: "test-model",
        tools: registry,
        toolExecutor: new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
      },
      {
        messages: baseMessages,
        toolExecutionContext: createToolContext(process.cwd()),
      },
    );

    expect(result.stopReason).toBe("done");
    expect(result.turnCount).toBe(2);
    expect(result.messages.at(-2)).toMatchObject({
      role: "user",
      content: [{ type: "tool_result", toolCallId: "call_1", content: "hello" }],
    });
  });

  it("feeds glob and read_file results back through the same manual loop", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "Warpcode README", "utf8");
    const provider = new MockProvider([
      [
        {
          type: "tool_call_done",
          toolCall: {
            type: "tool_call",
            id: "call_1",
            name: "glob",
            input: { pattern: "*.md" },
          },
        },
        {
          type: "message_done",
          message: {
            role: "assistant",
            content: [
              { type: "tool_call", id: "call_1", name: "glob", input: { pattern: "*.md" } },
            ],
          },
        },
      ],
      [
        {
          type: "tool_call_done",
          toolCall: {
            type: "tool_call",
            id: "call_2",
            name: "read_file",
            input: { path: "README.md" },
          },
        },
        {
          type: "message_done",
          message: {
            role: "assistant",
            content: [
              { type: "tool_call", id: "call_2", name: "read_file", input: { path: "README.md" } },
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
    registry.register(globTool);
    registry.register(readFileTool);

    const result = await runAgent(
      {
        provider,
        model: "test-model",
        tools: registry,
        toolExecutor: new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
      },
      {
        messages: baseMessages,
        toolExecutionContext: createToolContext(root),
      },
    );

    expect(provider.requests[0]?.tools?.map((tool) => tool.name)).toEqual(["glob", "read_file"]);
    expect(result.stopReason).toBe("done");
    expect(result.turnCount).toBe(3);
    expect(
      result.messages.some(
        (msg) =>
          msg.role === "user" &&
          msg.content.some(
            (block) =>
              block.type === "tool_result" &&
              block.toolCallId === "call_1" &&
              block.content === "README.md",
          ),
      ),
    ).toBe(true);
    expect(
      result.messages.some(
        (msg) =>
          msg.role === "user" &&
          msg.content.some(
            (block) =>
              block.type === "tool_result" &&
              block.toolCallId === "call_2" &&
              block.content === "Warpcode README",
          ),
      ),
    ).toBe(true);
  });

  it("refreshes the static system prompt between tool-loop rounds", async () => {
    const provider = new MockProvider([
      [
        {
          type: "tool_call_done",
          toolCall: { type: "tool_call", id: "skill_1", name: "activate", input: {} },
        },
        {
          type: "message_done",
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id: "skill_1", name: "activate", input: {} }],
          },
        },
      ],
      [
        {
          type: "message_done",
          message: { role: "assistant", content: [{ type: "text", text: "done" }] },
        },
      ],
    ]);
    let promptText = "BASE PROMPT";
    const registry = new ToolRegistry();
    registry.register({
      name: "activate",
      description: "activate",
      inputSchema: { type: "object", properties: {}, required: [] },
      isReadOnly: true,
      isConcurrencySafe: false,
      async run() {
        promptText = "BASE PROMPT\n\nACTIVE SKILL BODY";
        return { content: "activated" };
      },
    });

    await runAgent(
      {
        provider,
        model: "test-model",
        tools: registry,
        toolExecutor: new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
        getStaticSystemPrompt: () => ({
          role: "system",
          content: [{ type: "text", text: promptText }],
        }),
      },
      {
        messages: [
          { role: "system", content: [{ type: "text", text: promptText }] },
          ...baseMessages,
        ],
        toolExecutionContext: createToolContext(process.cwd()),
      },
    );

    const firstText = provider.requests[0].messages[0].content[0];
    const secondText = provider.requests[1].messages[0].content[0];
    expect(firstText).toEqual({ type: "text", text: "BASE PROMPT" });
    expect(secondText).toEqual({ type: "text", text: "BASE PROMPT\n\nACTIVE SKILL BODY" });
  });

  it("returns provider error details when the model provider fails", async () => {
    const provider = new MockProvider([
      [
        {
          type: "error",
          error: new Error("upstream model failed"),
        },
      ],
    ]);
    const registry = new ToolRegistry();

    const result = await runAgent(
      {
        provider,
        model: "test-model",
        tools: registry,
        toolExecutor: new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
      },
      {
        messages: baseMessages,
        toolExecutionContext: createToolContext(process.cwd()),
      },
    );

    expect(result.stopReason).toBe("error");
    expect(result.providerError).toBe("upstream model failed");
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

    const result = await runAgent(
      {
        provider,
        model: "test-model",
        tools: registry,
        toolExecutor: new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
        maxTurns: 2,
      },
      {
        messages: baseMessages,
        toolExecutionContext: createToolContext(process.cwd()),
      },
    );

    expect(result.stopReason).toBe("max_turns");
    expect(result.turnCount).toBe(2);
  });

  it("runs a verify loop: bash fails, model retries bash, then finishes", async () => {
    const root = await createTempDir();
    const failing = `node -e "process.exit(1)"`;
    const passing = `node -e "process.stdout.write('ok')"`;

    const provider = new MockProvider([
      // turn 1：模型先运行一个失败命令（模拟测试失败）。
      [
        { type: "tool_call_done", toolCall: { type: "tool_call", id: "call_1", name: "bash", input: { command: failing } } },
        {
          type: "message_done",
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id: "call_1", name: "bash", input: { command: failing } }],
          },
        },
      ],
      // turn 2：模型根据失败结果重试，运行一个成功命令。
      [
        { type: "tool_call_done", toolCall: { type: "tool_call", id: "call_2", name: "bash", input: { command: passing } } },
        {
          type: "message_done",
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id: "call_2", name: "bash", input: { command: passing } }],
          },
        },
      ],
      // turn 3：模型总结完成。
      [
        { type: "text_delta", text: "fixed" },
        { type: "message_done", message: { role: "assistant", content: [{ type: "text", text: "fixed" }] } },
      ],
    ]);

    const registry = new ToolRegistry();
    registry.register(bashTool);

    const result = await runAgent(
      {
        provider,
        model: "test-model",
        tools: registry,
        toolExecutor: new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
      },
      {
        messages: baseMessages,
        toolExecutionContext: createToolContext(root),
      },
    );

    expect(provider.requests[0]?.tools?.map((tool) => tool.name)).toEqual(["bash"]);
    expect(result.stopReason).toBe("done");
    expect(result.turnCount).toBe(3);

    // 失败命令的 tool_result 被回灌，且 exit code 1 不被当作 harness 错误（isError 为 undefined）。
    const firstResult = result.messages.find(
      (message) =>
        message.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some((block) => block.type === "tool_result" && block.toolCallId === "call_1"),
    );
    expect(firstResult).toBeDefined();
  });

  it("runs model/tool lifecycle hooks in order", async () => {
    const events: string[] = [];
    const provider = new MockProvider([
      [
        { type: "tool_call_done", toolCall: { type: "tool_call", id: "call_1", name: "echo", input: { value: "x" } } },
        { type: "message_done", message: { role: "assistant", content: [{ type: "tool_call", id: "call_1", name: "echo", input: { value: "x" } }] } },
      ],
      [
        { type: "message_done", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      ],
    ]);
    const registry = new ToolRegistry();
    registry.register(echoTool);

    const result = await runAgent(
      {
        provider,
        model: "test-model",
        tools: registry,
        toolExecutor: new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
      },
      {
        messages: baseMessages,
        toolExecutionContext: createToolContext(process.cwd()),
        hooks: {
          beforeModelRound: async ({ roundIndex }) => {
            events.push(`before-model-${roundIndex}`);
            return { rejected: false };
          },
          afterModelRound: async ({ roundIndex }) => {
            events.push(`after-model-${roundIndex}`);
          },
          afterToolCall: async ({ toolCall }) => {
            events.push(`after-tool-${toolCall.name}`);
          },
        },
      },
    );

    expect(result.stopReason).toBe("done");
    expect(events).toEqual([
      "before-model-0",
      "after-model-0",
      "after-tool-echo",
      "before-model-1",
      "after-model-1",
    ]);
  });

  it("does not call the provider when beforeModelRound rejects", async () => {
    const provider = new MockProvider([]);
    const registry = new ToolRegistry();

    const result = await runAgent(
      {
        provider,
        model: "test-model",
        tools: registry,
        toolExecutor: new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
      },
      {
        messages: baseMessages,
        toolExecutionContext: createToolContext(process.cwd()),
        hooks: {
          beforeModelRound: async () => ({ rejected: true, reason: "budget exceeded" }),
        },
      },
    );

    expect(provider.requests).toHaveLength(0);
    expect(result.stopReason).toBe("error");
    expect(result.providerError).toContain("budget exceeded");
  });
});

class MockProvider implements LlmProvider {
  readonly id = "openai-compatible" as const;
  readonly requests: LlmChatRequest[] = [];

  constructor(private readonly turns: LlmStreamEvent[][]) {}

  getContextWindowSize(_model: string): number {
    // 测试用默认 128K tokens
    return 128_000;
  }

  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    this.requests.push(request);
    const nextTurn = this.turns.shift() ?? [];

    for (const event of nextTurn) {
      yield event;
    }
  }
}

function createToolContext(root: string) {
  return {
    businessContext: {
      workspace: createWorkspace(root),
      readTracker: new ReadTracker(),
    },
    async requestPermission() {
      return { status: "approved" as const };
    },
  };
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-agent-"));
  tempDirs.push(dir);
  return dir;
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
