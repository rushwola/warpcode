/**
 * v0.19 Stage 1 测试：turn 状态机 + 单 turn 互斥 + status 唯一真相源。
 *
 * 覆盖不变量 1（单 turn 互斥）与 4（status 由 runtime statusChanged 单点广播）。
 * 不涉及中断（Stage 2 引入 cancelTurn / AbortSignal）。
 */

import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { LlmChatRequest, LlmProvider, LlmStreamEvent } from "../../src/llm/provider.js";
import { PermissionGate } from "../../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../../src/permissions/default-policy.js";
import { HookExecutor } from "../../src/hooks/executor.js";
import { HookRegistry } from "../../src/hooks/registry.js";
import { AgentRuntime } from "../../src/runtime/agent-runtime.js";
import { RuntimeBusyError, type TurnStatus } from "../../src/runtime/index.js";
import type { AppDependencies } from "../../src/runtime/bootstrap.js";
import type { RunningSession } from "../../src/session/running-session.js";
import { ToolExecutor } from "../../src/tools/executor.js";
import { ReadTracker } from "../../src/tools/read-tracker.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { writeFileTool } from "../../src/tools/write-file.js";
import { createWorkspace } from "../../src/workspace/workspace.js";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) {
    await import("node:fs/promises").then((m) => m.rm(tempDirs.pop()!, { recursive: true, force: true }));
  }
});

/**
 * 可控 provider：streamChat 产出前 await `block`，便于让 turn "卡住"测试并发；
 * 每轮消费一个 script（shift），避免跨轮重复读取同一脚本造成竞态。
 */
class ScriptedProvider implements LlmProvider {
  readonly id = "openai-compatible" as const;
  readonly requests: LlmChatRequest[] = [];
  block: Promise<void> = Promise.resolve();
  private turns: LlmStreamEvent[][] = [];

  /** 覆盖全部轮次脚本。 */
  setTurns(turns: LlmStreamEvent[][]): void {
    this.turns = turns;
  }
  /** 追加一轮脚本。 */
  enqueueTurn(turn: LlmStreamEvent[]): void {
    this.turns.push(turn);
  }

  getContextWindowSize(): number {
    return 128_000;
  }

  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    this.requests.push(request);
    await this.block;
    const next =
      this.turns.shift() ?? [
        { type: "message_done", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
      ];
    for (const e of next) yield e;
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
    get currentTurnCount() {
      return 0;
    },
    get currentUsage() {
      return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    },
  } as unknown as RunningSession;
}

async function makeRuntime(provider: ScriptedProvider, opts: { withWriteTool?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "warpcode-turn-"));
  tempDirs.push(root);
  const workspace = createWorkspace(root);
  const readTracker = new ReadTracker();
  const tools = new ToolRegistry();
  if (opts.withWriteTool) tools.register(writeFileTool);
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
  // 非空初始历史避免触发自动会话命名持久化（writeSessionMetadata 落盘）。
  const runtime = new AgentRuntime(deps, {
    runningSession: stubRunningSession(),
    initialMessages: [{ role: "assistant", content: [{ type: "text", text: "ready" }] }],
  });
  return { runtime, root };
}

describe("v0.19 Stage 1: turn lifecycle state machine", () => {
  it("正常 turn：广播 statusChanged(running -> idle) + turnStarted", async () => {
    const provider = new ScriptedProvider();
    const { runtime } = await makeRuntime(provider);

    const statuses: TurnStatus[] = [];
    let turnStartedId: string | undefined;
    runtime.events.on("statusChanged", (s) => statuses.push(s));
    runtime.events.on("turnStarted", (p) => {
      turnStartedId = p.turnId;
    });

    expect(runtime.getStatus()).toBe("idle");
    await runtime.sendUserMessage("hello");

    expect(statuses).toEqual(["running", "idle"]);
    expect(runtime.getStatus()).toBe("idle");
    expect(turnStartedId).toBeTruthy();
    expect(typeof turnStartedId).toBe("string");
  });

  it("单 turn 互斥：turn 运行中再发 sendUserMessage 抛 RuntimeBusyError", async () => {
    const provider = new ScriptedProvider();
    // 让 turn 卡住，使第一个 sendUserMessage 不返回。
    let release!: () => void;
    provider.block = new Promise<void>((r) => {
      release = r;
    });
    const { runtime } = await makeRuntime(provider);

    const statuses: TurnStatus[] = [];
    runtime.events.on("statusChanged", (s) => statuses.push(s));

    const firstTurn = runtime.sendUserMessage("first");
    // 让 runAgent 进入并卡在 provider.block 上。
    await new Promise((r) => setTimeout(r, 10));

    expect(runtime.getStatus()).toBe("running");
    expect(statuses).toEqual(["running"]);

    // 并发调用应被拒（直接调用方的编程错误）。
    await expect(runtime.sendUserMessage("second")).rejects.toBeInstanceOf(RuntimeBusyError);

    // 释放，让第一个 turn 完成。
    release();
    await firstTurn;

    expect(runtime.getStatus()).toBe("idle");
    expect(statuses).toEqual(["running", "idle"]);
  });

  it("error 后可恢复：status -> error，下一次 send 正常回到 running -> idle", async () => {
    const provider = new ScriptedProvider();
    provider.setTurns([[{ type: "error", error: new Error("boom") }]]);
    const { runtime } = await makeRuntime(provider);

    const statuses: TurnStatus[] = [];
    runtime.events.on("statusChanged", (s) => statuses.push(s));
    // 真实 UI 总会订阅 error 事件；Node EventEmitter 无 error 监听时 emit 会抛，
    // 这里注册一个空监听以还原生产行为。
    runtime.events.on("error", () => {});

    // 第一轮：provider 返回 error 事件。
    await runtime.sendUserMessage("will fail");
    expect(runtime.getStatus()).toBe("error");
    expect(statuses).toEqual(["running", "error"]);

    // 第二轮：恢复正常 script，应从 error -> running -> idle。
    provider.setTurns([
      [{ type: "message_done", message: { role: "assistant", content: [{ type: "text", text: "recovered" }] } }],
    ]);
    statuses.length = 0;
    await runtime.sendUserMessage("retry");
    expect(runtime.getStatus()).toBe("idle");
    // 从 error 恢复：error -> running -> idle（current 在上一轮 finally 已清空，不抛 busy）。
    expect(statuses).toEqual(["running", "idle"]);
  });

  it("权限审批：status 在 running -> waiting_permission -> running -> idle 间迁移", async () => {
    const provider = new ScriptedProvider();
    provider.setTurns([
      [
        // round 0：模型请求 write_file（默认模式需确认）
        {
          type: "tool_call_done",
          toolCall: {
            type: "tool_call",
            id: "w1",
            name: "write_file",
            input: { path: "out.txt", content: "hi\n" },
          },
        },
        {
          type: "message_done",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_call",
                id: "w1",
                name: "write_file",
                input: { path: "out.txt", content: "hi\n" },
              },
            ],
          },
        },
      ],
      [
        // round 1：权限批准、write_file 执行后，模型自然结束
        { type: "message_done", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      ],
    ]);
    const { runtime } = await makeRuntime(provider, { withWriteTool: true });

    const statuses: TurnStatus[] = [];
    runtime.events.on("statusChanged", (s) => statuses.push(s));
    // 自动批准权限请求。
    runtime.events.on("permissionRequested", (_req, response) => response.approve());

    await runtime.sendUserMessage("write it");

    expect(runtime.getStatus()).toBe("idle");
    // 应包含 waiting_permission 子状态的往返迁移。
    expect(statuses).toEqual(["running", "waiting_permission", "running", "idle"]);
  });
});
