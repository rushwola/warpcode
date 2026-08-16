import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runAgent } from "../src/agent/run-agent.js";
import type { LlmChatRequest, LlmProvider, LlmStreamEvent } from "../src/llm/provider.js";
import { PermissionGate } from "../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";
import { HookExecutor } from "../src/hooks/executor.js";
import { HookRegistry } from "../src/hooks/registry.js";
import { AgentRuntime } from "../src/runtime/agent-runtime.js";
import type { AppDependencies } from "../src/runtime/bootstrap.js";
import type { RunningSession } from "../src/session/running-session.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { ReadTracker } from "../src/tools/read-tracker.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { writeFileTool } from "../src/tools/write-file.js";
import { updateTodoTool } from "../src/working-memory/todo/tool.js";
import { createWorkspace } from "../src/workspace/workspace.js";

class Provider implements LlmProvider {
  readonly id = "openai-compatible" as const;
  readonly requests: LlmChatRequest[] = [];

  constructor(private readonly turns: LlmStreamEvent[][]) {}

  getContextWindowSize(): number {
    return 128_000;
  }

  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    this.requests.push(request);
    for (const event of this.turns.shift() ?? []) yield event;
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Hooks lifecycle integration", () => {
  it("dispatches afterFileWrite only for explicit file tools, not any metadata with path", async () => {
    const provider = new Provider([
      [
        { type: "tool_call_done", toolCall: { type: "tool_call", id: "todo", name: "update_todo", input: { items: [] } } },
        { type: "message_done", message: { role: "assistant", content: [{ type: "tool_call", id: "todo", name: "update_todo", input: { items: [] } }] } },
      ],
      [{ type: "message_done", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }],
    ]);
    const tools = new ToolRegistry();
    tools.register(updateTodoTool);
    const registry = new HookRegistry();
    registry.loadFromConfig({
      hooks: { afterFileWrite: [{ hooks: [{ type: "command", command: "false" }] }] },
    });
    const hookExecutor = new HookExecutor(registry, process.cwd());
    let fileHookExecutions = 0;
    const sessionState = { todos: { getTodos: () => [], setTodos: () => {} } };

    const result = await runAgent(
      {
        provider,
        model: "test",
        tools,
        toolExecutor: new ToolExecutor(tools, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
      },
      {
        messages: [{ role: "user", content: [{ type: "text", text: "clear todos" }] }],
        toolExecutionContext: {
          businessContext: {
            workspace: createWorkspace(process.cwd()),
            readTracker: new ReadTracker(),
            sessionState,
          },
          requestPermission: async () => ({ status: "approved" }),
        },
        hooks: {
          afterToolCall: async ({ toolCall }) => {
            if (toolCall.name === "edit_file" || toolCall.name === "write_file") {
              const batch = await hookExecutor.execute("afterFileWrite", {}, { mode: "observing", matcher: toolCall.name });
              fileHookExecutions += batch.executedCount;
            }
          },
        },
      },
    );

    expect(result.stopReason).toBe("done");
    expect(fileHookExecutions).toBe(0);
  });

  it("asks for afterFileWrite trust only after the file has been written", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "warpcode-hook-runtime-"));
    tempDirs.push(root);
    await mkdir(path.join(root, "src"));
    const provider = new Provider([
      [
        {
          type: "tool_call_done",
          toolCall: {
            type: "tool_call",
            id: "write",
            name: "write_file",
            input: { path: "src/index.ts", content: "export function answer() { return 42; }\n" },
          },
        },
        {
          type: "message_done",
          message: {
            role: "assistant",
            content: [{
              type: "tool_call",
              id: "write",
              name: "write_file",
              input: { path: "src/index.ts", content: "export function answer() { return 42; }\n" },
            }],
          },
        },
      ],
      [{ type: "message_done", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }],
    ]);
    const workspace = createWorkspace(root);
    const readTracker = new ReadTracker();
    const tools = new ToolRegistry();
    tools.register(writeFileTool);
    const hookRegistry = new HookRegistry();
    hookRegistry.loadFromConfig({
      hooks: {
        afterFileWrite: [{
          match: "write_file",
          hooks: [{ type: "command", command: "printf hook-ran > hook-marker" }],
        }],
      },
    });
    const toolExecutor = new ToolExecutor(tools, new PermissionGate(DEFAULT_PERMISSION_POLICY));
    const events: string[] = [];
    const hookLogs: unknown[] = [];
    const runningSession = {
      sessionId: "test-session",
      sessionLog: { close: async () => {} },
      getTodos: () => [],
      getLoadedMcpTools: () => [],
      recordMessage: async () => {},
      recordToolCall: async () => {},
      recordToolResult: async () => {},
      recordHookExecution: async (log: unknown) => { hookLogs.push(log); },
      recordUsage: async () => {},
      recordTurn: async () => {},
      recordTurnStarted: async () => {},
      recordTurnAborted: async () => {},
      get currentTurnCount() { return 0; },
      get currentUsage() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
    } as unknown as RunningSession;
    const skillRegistry = {
      list: () => [],
      getActive: () => null,
    };
    const deps = {
      // v0.21：agent-runtime 改读 mainModel（已解析的 provider + 上游 model id）与 config。
      mainModel: { provider, providerId: "test", modelId: "test", upstreamModelId: "test", contextWindow: 128_000 },
      subagentModel: { provider, providerId: "test", modelId: "test", upstreamModelId: "test", contextWindow: 128_000 },
      config: {
        runtime: { contextWindow: null, shell: "auto", contextDebug: false },
        features: { memory: true, todo: true, hooks: true, projectInstructions: true, webSearch: false },
      },
      workspace,
      tools,
      toolExecutor,
      toolBusinessContext: { workspace, readTracker },
      projectInstructions: null,
      memory: null,
      skillRegistry,
      hookRegistry,
      hookExecutor: new HookExecutor(hookRegistry, root),
      staticSystemMessage: { role: "system", content: [{ type: "text", text: "test" }] },
    } as unknown as AppDependencies;
    const runtime = new AgentRuntime(deps, {
      runningSession,
      // 非空历史避免测试触发与 Hook 无关的自动会话命名持久化。
      initialMessages: [{ role: "assistant", content: [{ type: "text", text: "ready" }] }],
    });

    runtime.events.on("permissionRequested", (request, response) => {
      if (request.kind === "hook_trust") {
        events.push("hook-trust");
        void access(path.join(root, "src/index.ts")).then(
          () => response.approve(),
          () => response.deny(),
        );
        return;
      }
      events.push("file-permission");
      response.approve();
    });
    runtime.events.on("hookExecuted", () => events.push("hook-executed"));

    await runtime.sendUserMessage("create src/index.ts");

    expect(events).toEqual(["file-permission", "hook-trust", "hook-executed"]);
    expect(await readFile(path.join(root, "src/index.ts"), "utf8"))
      .toBe("export function answer() { return 42; }\n");
    expect(await readFile(path.join(root, "hook-marker"), "utf8")).toBe("hook-ran");
    expect(hookLogs).toHaveLength(1);
  });
});
