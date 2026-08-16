/**
 * v0.19 Stage 2 测试：中断（cancelTurn）+ transcript 修复 + AbortSignal 穿透。
 *
 * 覆盖不变量 2（可中断）、3（transcript 永远合法）、5（中断可清理）、6（错误可恢复）。
 * 重点验证 design §7 三种中断位置（A/B/C）下，内存 history 中每个 assistant 的 tool_use
 * 都有配对 tool_result，可 resume / 直接调 provider 不 400。
 */

import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type {
  LlmChatRequest,
  LlmMessage,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCallContent,
} from "../../src/llm/provider.js";
import { PermissionGate } from "../../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../../src/permissions/default-policy.js";
import { HookExecutor } from "../../src/hooks/executor.js";
import { HookRegistry } from "../../src/hooks/registry.js";
import { AgentRuntime } from "../../src/runtime/agent-runtime.js";
import type { TurnOutcome } from "../../src/runtime/index.js";
import type { AppDependencies } from "../../src/runtime/bootstrap.js";
import type { RunningSession } from "../../src/session/running-session.js";
import { ToolExecutor } from "../../src/tools/executor.js";
import { ReadTracker } from "../../src/tools/read-tracker.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import type { ToolDefinition } from "../../src/tools/types.js";
import { writeFileTool } from "../../src/tools/write-file.js";
import { createWorkspace } from "../../src/workspace/workspace.js";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) {
    await import("node:fs/promises").then((m) => m.rm(tempDirs.pop()!, { recursive: true, force: true }));
  }
});

/**
 * 可中断感知的 provider：每轮可指定 events 与是否在末尾挂起（hangUntilAbort）。
 * 挂起时 streamChat 不 yield message_done，等到 signal abort 才返回，用于模拟 Case A
 * （中断发生在模型流式输出过程中）。
 */
class AbortAwareProvider implements LlmProvider {
  readonly id = "openai-compatible" as const;
  readonly requests: LlmChatRequest[] = [];
  private turns: { events: LlmStreamEvent[]; hangUntilAbort?: boolean }[] = [];

  setTurns(turns: { events: LlmStreamEvent[]; hangUntilAbort?: boolean }[]): void {
    this.turns = turns;
  }

  getContextWindowSize(): number {
    return 128_000;
  }

  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    this.requests.push(request);
    const turn = this.turns.shift() ?? { events: [] };
    for (const e of turn.events) yield e;
    if (turn.hangUntilAbort && !request.signal?.aborted) {
      // 挂起直到 turn signal abort（不 yield message_done）。
      await new Promise<void>((resolve) => {
        request.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    }
  }
}

function stubRunningSession(): RunningSession {
  return {
    sessionId: "test-session",
    sessionLog: { close: async () => {} },
    getTodos: () => [],
    getLoadedMcpTools: () => [],
    recordMessage: async () => {},
    recordMessages: async () => {},
    recordToolCall: async () => {},
    recordToolResult: async () => {},
    recordHookExecution: async () => {},
    recordUsage: async () => {},
    recordTurn: async () => {},
    recordModeChange: async () => {},
    recordTurnStarted: async () => {},
    recordTurnAborted: async () => {},
    recordModelSwitch: async () => {},
    flushPendingModelMeta: async () => {},
    get currentTurnCount() {
      return 0;
    },
    get currentUsage() {
      return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    },
  } as unknown as RunningSession;
}

async function makeRuntime(
  provider: AbortAwareProvider,
  extraTools: ToolDefinition[] = [],
): Promise<AgentRuntime> {
  const root = await mkdtemp(path.join(os.tmpdir(), "warpcode-cancel-"));
  tempDirs.push(root);
  const workspace = createWorkspace(root);
  const readTracker = new ReadTracker();
  const tools = new ToolRegistry();
  for (const t of extraTools) tools.register(t);
  tools.register(writeFileTool);
  const hookRegistry = new HookRegistry();
  const toolExecutor = new ToolExecutor(tools, new PermissionGate(DEFAULT_PERMISSION_POLICY));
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
    skillRegistry: { list: () => [], getActive: () => null },
    hookRegistry,
    hookExecutor: new HookExecutor(hookRegistry, root),
    staticSystemMessage: { role: "system", content: [{ type: "text", text: "test" }] },
  } as unknown as AppDependencies;
  return new AgentRuntime(deps, {
    runningSession: stubRunningSession(),
    initialMessages: [{ role: "assistant", content: [{ type: "text", text: "ready" }] }],
  });
}

/**
 * 断言 transcript 合法：每个 assistant 消息里的 tool_use 都有对应 tool_result。
 * 这是 design §7.4 的核心不变量——中断后直接调 provider 不会 400。
 */
function assertTranscriptLegal(messages: LlmMessage[]): void {
  const toolUseIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role === "assistant") {
      for (const block of msg.content) {
        if (block.type === "tool_call") toolUseIds.add(block.id);
      }
    }
  }
  const toolResultIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role === "user") {
      for (const block of msg.content) {
        if (block.type === "tool_result") toolResultIds.add(block.toolCallId);
      }
    }
  }
  for (const id of toolUseIds) {
    expect(toolResultIds.has(id), `tool_use ${id} 缺少配对 tool_result`).toBe(true);
  }
}

/** 让 turn 进入阻塞点的小延时。 */
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("v0.19 Stage 2: cancelTurn + transcript 修复", () => {
  it("Case A：中断在模型流式输出过程中 -> 已 stream 文本保留为 assistant 文本消息", async () => {
    const provider = new AbortAwareProvider();
    provider.setTurns([
      {
        events: [
          { type: "text_delta", text: "partial " },
          { type: "text_delta", text: "response" },
        ],
        hangUntilAbort: true,
      },
    ]);
    const runtime = await makeRuntime(provider);
    runtime.events.on("error", () => {});

    let abortedPayload: { turnId: string; reason: string } | undefined;
    runtime.events.on("turnAborted", (p) => {
      abortedPayload = p;
    });

    const turnPromise: Promise<unknown> = runtime.sendUserMessage("hello");
    await tick(); // 让 runAgent 进入并卡在 provider 挂起点

    const outcome = await runtime.cancelTurn();
    await turnPromise;

    expect(outcome).toBe<TurnOutcome>("aborted");
    expect(abortedPayload).toBeTruthy();
    // 已 stream 文本应作为完整 assistant 文本消息保留在历史中。
    const messages = runtime.getMessages();
    const assistantText = messages
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => (b as { type: "text"; text: string }).text)
      .join("");
    expect(assistantText).toContain("partial response");
    // 无 tool_use，transcript 天然合法。
    assertTranscriptLegal(messages);
  });

  it("Case B：中断在工具执行期间 -> 在途工具终止 + 未启动工具合成 cancelled，transcript 合法", async () => {
    const provider = new AbortAwareProvider();
    const toolCalls: LlmToolCallContent[] = [
      { type: "tool_call", id: "b1", name: "block_tool", input: {} },
      { type: "tool_call", id: "s1", name: "simple_tool", input: {} },
    ];
    provider.setTurns([
      {
        events: [
          { type: "tool_call_done", toolCall: toolCalls[0] },
          { type: "tool_call_done", toolCall: toolCalls[1] },
          { type: "message_done", message: { role: "assistant", content: toolCalls } },
        ],
      },
    ]);

    // block_tool：模拟长任务，等到 signal abort 才返回。
    const blockTool: ToolDefinition = {
      name: "block_tool",
      description: "blocks until abort",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      isReadOnly: true,
      isConcurrencySafe: false,
      async run(_input, context) {
        if (context.signal?.aborted) return { content: "aborted before start" };
        await new Promise<void>((resolve) => {
          context.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: "aborted mid-run" };
      },
    };
    const simpleTool: ToolDefinition = {
      name: "simple_tool",
      description: "simple",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      isReadOnly: true,
      isConcurrencySafe: true,
      async run() {
        return { content: "should not run" };
      },
    };
    const runtime = await makeRuntime(provider, [blockTool, simpleTool]);
    runtime.events.on("error", () => {});

    const turnPromise = runtime.sendUserMessage("run tools");
    await tick(); // 让 executeToolCalls 进入 block_tool 并卡住

    const outcome = await runtime.cancelTurn();
    await turnPromise;

    expect(outcome).toBe<TurnOutcome>("aborted");
    const messages = runtime.getMessages();
    assertTranscriptLegal(messages);
    // 未启动的 simple_tool 应有合成的 cancelled result。
    const results = messages
      .filter((m) => m.role === "user")
      .flatMap((m) => m.content)
      .filter((b) => b.type === "tool_result") as Array<{
      type: "tool_result";
      toolCallId: string;
      content: string;
      metadata?: Record<string, unknown>;
    }>;
    const s1Result = results.find((r) => r.toolCallId === "s1");
    expect(s1Result).toBeTruthy();
    expect(s1Result?.content).toContain("Cancelled");
  });

  it("Case C：中断在权限审批上 -> pending 审批结算为 rejected，transcript 合法", async () => {
    const provider = new AbortAwareProvider();
    provider.setTurns([
      {
        events: [
          {
            type: "tool_call_done",
            toolCall: { type: "tool_call", id: "w1", name: "write_file", input: { path: "o.txt", content: "x\n" } },
          },
          {
            type: "message_done",
            message: {
              role: "assistant",
              content: [
                { type: "tool_call", id: "w1", name: "write_file", input: { path: "o.txt", content: "x\n" } },
              ],
            },
          },
        ],
      },
    ]);
    const runtime = await makeRuntime(provider);
    runtime.events.on("error", () => {});
    // 故意不 approve 权限，让 requestPermission 挂起（Case C）。
    runtime.events.on("permissionRequested", () => {});

    const turnPromise = runtime.sendUserMessage("write it");
    await tick(); // 让 write_file 进入权限审批等待

    const outcome = await runtime.cancelTurn();
    await turnPromise;

    expect(outcome).toBe<TurnOutcome>("aborted");
    const messages = runtime.getMessages();
    assertTranscriptLegal(messages); // write_file 的 tool_use 有配对 result
  });

  it("cancelTurn 幂等：aborting 状态重复调用返回同一 settled，不重复 kill", async () => {
    const provider = new AbortAwareProvider();
    provider.setTurns([{ events: [], hangUntilAbort: true }]);
    const runtime = await makeRuntime(provider);
    runtime.events.on("error", () => {});

    const turnPromise = runtime.sendUserMessage("hang");
    await tick();

    const first = runtime.cancelTurn();
    // 立即再调一次（turn 仍在 aborting）。
    const second = runtime.cancelTurn();
    const [o1, o2] = await Promise.all([first, second]);
    await turnPromise;

    expect(o1).toBe<TurnOutcome>("aborted");
    expect(o2).toBe<TurnOutcome>("aborted");
  });

  it("中断后可立即发新消息（current 已清空，不卡死）", async () => {
    const provider = new AbortAwareProvider();
    provider.setTurns([{ events: [{ type: "text_delta", text: "partial" }], hangUntilAbort: true }]);
    const runtime = await makeRuntime(provider);
    runtime.events.on("error", () => {});

    const first = runtime.sendUserMessage("first");
    await tick();
    await runtime.cancelTurn();
    await first;

    // 中断后立即发新消息，应正常完成（不变量 6：可恢复）。
    provider.setTurns([
      { events: [{ type: "message_done", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }] },
    ]);
    await runtime.sendUserMessage("second");
    // 走到这里说明没抛 RuntimeBusyError，turn 正常完成。
    expect(runtime.getStatus()).toBe("idle");
  });

  it("cancelTurn 无运行中 turn 时返回 undefined（no-op，边界场景 #2/#13）", async () => {
    const provider = new AbortAwareProvider();
    const runtime = await makeRuntime(provider);
    const result = await runtime.cancelTurn();
    expect(result).toBeUndefined();
    expect(runtime.getStatus()).toBe("idle");
  });

  it("closed runtime：close 后 sendUserMessage/cancelTurn 拒绝且不卡死（边界场景 #13）", async () => {
    const provider = new AbortAwareProvider();
    const runtime = await makeRuntime(provider);
    await runtime.close();
    await expect(runtime.sendUserMessage("x")).rejects.toThrow(/closed/i);
    await expect(runtime.cancelTurn()).rejects.toThrow(/closed/i);
  });
});
