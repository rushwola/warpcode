/**
 * v0.21：会话级模型切换测试。
 *
 * 覆盖：
 * - 初始模型来自 deps.mainModel；resume 时可用 restoredModel 覆盖
 * - setModel 校验（未知 provider / 缺凭证抛错），同 ref 幂等
 * - setModel 发射 modelChanged 并记录 model_switched
 * - 下一轮 turn 使用切换后的 provider + model（而不是启动时固定的 mainModel）
 */

import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LlmChatRequest, LlmProvider, LlmStreamEvent } from "../../src/llm/provider.js";
import { PermissionGate } from "../../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../../src/permissions/default-policy.js";
import { HookExecutor } from "../../src/hooks/executor.js";
import { HookRegistry } from "../../src/hooks/registry.js";
import { AgentRuntime } from "../../src/runtime/agent-runtime.js";
import type { AppDependencies } from "../../src/runtime/bootstrap.js";
import type { RunningSession } from "../../src/session/running-session.js";
import { ToolExecutor } from "../../src/tools/executor.js";
import { ReadTracker } from "../../src/tools/read-tracker.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { createWorkspace } from "../../src/workspace/workspace.js";
import type { ResolvedConfig } from "../../src/config/types.js";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) {
    await import("node:fs/promises").then((m) => m.rm(tempDirs.pop()!, { recursive: true, force: true }));
  }
});

class ScriptedProvider implements LlmProvider {
  readonly id = "openai-compatible" as const;
  readonly requests: LlmChatRequest[] = [];
  readonly contextWindowCalls: string[] = [];
  constructor(private readonly reply = "ok") {}
  getContextWindowSize(model: string): number {
    this.contextWindowCalls.push(model);
    return 128_000;
  }
  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    this.requests.push(request);
    yield { type: "message_done", message: { role: "assistant", content: [{ type: "text", text: this.reply }] } };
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
    recordModelSwitch: vi.fn(async () => {}),
    flushPendingModelMeta: vi.fn(async () => {}),
    get currentTurnCount() {
      return 0;
    },
    get currentUsage() {
      return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    },
  } as unknown as RunningSession;
}

async function makeRuntime() {
  const root = await mkdtemp(path.join(os.tmpdir(), "warpcode-model-"));
  tempDirs.push(root);
  const workspace = createWorkspace(root);
  const readTracker = new ReadTracker();
  const tools = new ToolRegistry();
  const hookRegistry = new HookRegistry();
  const toolExecutor = new ToolExecutor(tools, new PermissionGate(DEFAULT_PERMISSION_POLICY));

  const providerA = new ScriptedProvider("from-a");
  const providerB = new ScriptedProvider("from-b");

  // 两个 provider：a 有凭证，b 缺凭证，c 未定义（不在 providers 里）。
  const config = {
    model: "alpha/model-a",
    providers: {
      alpha: {
        id: "alpha",
        name: "Alpha",
        api: "openai-compatible",
        baseURL: "https://a.example/v1",
        headers: {},
        body: {},
        models: { "model-a": { name: "Model A", limit: {} } },
        missingCredential: false,
        keyless: false,
        contextWindowOverride: null,
      },
      beta: {
        id: "beta",
        name: "Beta",
        api: "openai-compatible",
        baseURL: "https://b.example/v1",
        headers: {},
        body: {},
        models: { "model-b": { name: "Model B", limit: {} } },
        missingCredential: true,
        keyless: false,
        contextWindowOverride: null,
      },
    },
    registry: new Map<string, LlmProvider>([
      ["alpha", providerA],
      ["beta", providerB],
    ]),
    agents: {},
    permissions: DEFAULT_PERMISSION_POLICY,
    runtime: { contextWindow: null, shell: "auto", contextDebug: false },
    features: { memory: true, todo: true, hooks: true, projectInstructions: true, webSearch: false },
  } as unknown as ResolvedConfig;

  const mainModel = {
    provider: providerA,
    providerId: "alpha",
    modelId: "model-a",
    upstreamModelId: "model-a",
    contextWindow: 128_000,
  };

  const deps = {
    mainModel,
    subagentModel: mainModel,
    config,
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

  const runningSession = stubRunningSession();
  const runtime = new AgentRuntime(deps, {
    runningSession,
    initialMessages: [{ role: "assistant", content: [{ type: "text", text: "ready" }] }],
  });
  runtime.events.on("error", () => {});
  return { runtime, providerA, providerB, runningSession };
}

describe("v0.21 runtime model switching", () => {
  it("初始模型是 deps.mainModel，getCurrentModel 返回规范 ref", () => {
    return makeRuntime().then(({ runtime }) => {
      expect(runtime.getCurrentModel()).toEqual({
        ref: "alpha/model-a",
        providerId: "alpha",
        modelId: "model-a",
        upstreamModelId: "model-a",
      });
    });
  });

  it("setModel 切换到另一个 modelId 发射 modelChanged 并写审计；相同 ref 幂等", async () => {
    const { runtime, runningSession } = await makeRuntime();
    const record = runningSession.recordModelSwitch as ReturnType<typeof vi.fn>;

    const seen: Array<{ ref: string; prevRef: string | null; reason: string }> = [];
    runtime.events.on("modelChanged", (m, prev, reason) => {
      seen.push({ ref: m.ref, prevRef: prev?.ref ?? null, reason });
    });

    runtime.setModel("alpha/model-a"); // 相同，幂等无事件
    runtime.setModel("alpha/model-a");
    expect(seen).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();

    // modelId 含 "/" 也合法（provider/modelId 按第一个斜杠切分）
    runtime.setModel("alpha/org/model-x");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ ref: "alpha/org/model-x", prevRef: "alpha/model-a", reason: "user_command" });
    expect(runtime.getCurrentModel().ref).toBe("alpha/org/model-x");
    expect(record).toHaveBeenCalledWith({
      ref: "alpha/org/model-x",
      providerId: "alpha",
      modelId: "org/model-x",
      reason: "user_command",
    });
  });

  it("setModel 按上游模型 id 判等：别名 ref 与裸写上游 id 视为同一模型，不触发假切换", async () => {
    const { runtime, runningSession } = await makeRuntime();
    const record = runningSession.recordModelSwitch as ReturnType<typeof vi.fn>;

    // 给 alpha 加一个带 id 映射的模型：别名 "doubao"，上游 id "Doubao-Upstream"。
    const alpha = (
      runtime as unknown as { deps: { config: ResolvedConfig } }
    ).deps.config.providers.alpha!;
    (alpha.models as Record<string, { id?: string; limit: unknown }>)["doubao"] = {
      id: "Doubao-Upstream",
      limit: {},
    };

    const seen: unknown[] = [];
    runtime.events.on("modelChanged", (m) => seen.push(m.ref));

    // 先用别名切过去（真正的切换）。
    runtime.setModel("alpha/doubao");
    expect(seen).toEqual(["alpha/doubao"]);
    record.mockClear();

    // 再用"裸写上游 id"的 ref 切同一个模型：上游身份相同，必须幂等，无事件、无审计。
    runtime.setModel("alpha/Doubao-Upstream");
    expect(seen).toEqual(["alpha/doubao"]);
    expect(record).not.toHaveBeenCalled();
  });

  it("setModel 对未知 provider 抛错", async () => {
    const { runtime } = await makeRuntime();
    expect(() => runtime.setModel("ghost/whatever")).toThrow(/unknown provider "ghost"/);
  });

  it("setModel 对缺凭证 provider 抛错", async () => {
    const { runtime } = await makeRuntime();
    expect(() => runtime.setModel("beta/model-b")).toThrow(/No credential for provider "beta"/);
  });

  it("resume 时 restoredModel 覆盖默认模型", async () => {
    const { runtime, providerB } = await makeRuntime();
    // 重新构造一个带 restoredModel 的 runtime（模拟 manager 从 session log 恢复）。
    const beta = (
      runtime as unknown as { deps: { config: ResolvedConfig } }
    ).deps.config.providers.beta!;
    (beta as { missingCredential: boolean }).missingCredential = false;

    const root2 = await mkdtemp(path.join(os.tmpdir(), "warpcode-model-resume-"));
    tempDirs.push(root2);
    const workspace2 = createWorkspace(root2);
    const tools2 = new ToolRegistry();
    const te2 = new ToolExecutor(tools2, new PermissionGate(DEFAULT_PERMISSION_POLICY));
    const deps2 = {
      mainModel: {
        provider: new ScriptedProvider(),
        providerId: "alpha",
        modelId: "model-a",
        upstreamModelId: "model-a",
        contextWindow: 128_000,
      },
      config: (runtime as unknown as { deps: { config: ResolvedConfig } }).deps.config,
      workspace: workspace2,
      tools: tools2,
      toolExecutor: te2,
      toolBusinessContext: { workspace: workspace2, readTracker: new ReadTracker() },
      projectInstructions: null,
      memory: null,
      skillRegistry: { list: () => [], getActive: () => null },
      hookRegistry: new HookRegistry(),
      hookExecutor: new HookExecutor(new HookRegistry(), root2),
      staticSystemMessage: { role: "system", content: [{ type: "text", text: "t" }] },
    } as unknown as AppDependencies;
    const resumed = new AgentRuntime(deps2, {
      runningSession: stubRunningSession(),
      initialMessages: [{ role: "assistant", content: [{ type: "text", text: "ready" }] }],
      restoredModel: {
        provider: providerB,
        providerId: "beta",
        modelId: "model-b",
        upstreamModelId: "model-b",
        contextWindow: 128_000,
      },
    });
    resumed.events.on("error", () => {});
    expect(resumed.getCurrentModel().ref).toBe("beta/model-b");
  });

  it("切换后的模型在下一轮 turn 真正生效（provider + model 都变）", async () => {
    const { runtime, providerA, providerB } = await makeRuntime();
    // beta 缺凭证无法直接切；再造一个有凭证的 provider 走 registry 验证"换 provider"路径。
    // 这里通过把 beta 标记为有凭证来模拟（registry 已有 providerB 实例）。
    const beta = (
      runtime as unknown as { deps: { config: ResolvedConfig } }
    ).deps.config.providers.beta!;
    (beta as { missingCredential: boolean }).missingCredential = false;

    runtime.setModel("beta/model-b");

    await runtime.sendUserMessage("use beta now");
    expect(providerB.requests).toHaveLength(1);
    expect(providerB.requests[0]!.model).toBe("model-b");
    expect(providerA.requests).toHaveLength(0);
  });

  it("每轮用 ResolvedModel.contextWindow（已含 limit.context），不再用上游 id 反查 provider", async () => {
    const { runtime, providerA } = await makeRuntime();
    // activeModel.contextWindow 在 makeRuntime 里固定为 128_000 并透传给 runAgent；
    // runAgent 不应再调 provider.getContextWindowSize（那会用上游 id 反查按别名建键的映射，
    // 在别名 ≠ 上游 id 时查不到而错误回退 128K）。
    await runtime.sendUserMessage("hello");
    expect(providerA.contextWindowCalls).toHaveLength(0);
  });

  it("model.limit.output 透传到请求的 maxTokens（未声明时为 undefined）", async () => {
    const { runtime, providerA } = await makeRuntime();

    // 未声明 limit.output：请求里 maxTokens 为 undefined，adapter 不传 max_tokens。
    await runtime.sendUserMessage("first");
    expect(providerA.requests.at(-1)!.maxTokens).toBeUndefined();

    // 声明了 limit.output = 4096：runAgent 把它作为 maxTokens 透传给 streamChat。
    const rt = runtime as unknown as { currentModel: { maxOutputTokens?: number } };
    rt.currentModel.maxOutputTokens = 4096;
    await runtime.sendUserMessage("second");
    expect(providerA.requests.at(-1)!.maxTokens).toBe(4096);
  });
});
