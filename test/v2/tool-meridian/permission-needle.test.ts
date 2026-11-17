/**
 * 权限经单测：before:guardedExecute 上的 short-circuit 针（spec §7 决策矩阵）。
 *
 * 不跑完整内核：针处理器只依赖 qi（ToolTurnQi）、qi.zang.projection 与注入的
 * PermissionRequester，用 factoryC 造最小 locator、ScriptedPermission 编排应答，
 * 每个矩阵格子可精确构造。经络挂载点（穴道名/kind）由本文件末尾的装配测试固化，
 * 完整 turn 行为留给 meridian-e2e 与 M7 场景测试。
 */
import { describe, expect, it, vi } from "vitest";
import type { LlmToolCallContent } from "../../../src/llm/provider.js";
import {
  MeridianAbortError,
  TypedEventBus,
} from "../../../src/v2/kernel/index.js";
import type {
  ProjectionBus,
  ProjectionEvents,
} from "../../../src/v2/contract/events.js";
import type { ToolOutcome, ToolRiskLevel } from "../../../src/v2/contract/qi.js";
import type { TurnState } from "../../../src/v2/kernel/index.js";
import {
  PERMISSION_NEEDLE_TIMEOUT_MS,
  createPermissionNeedle,
} from "../../../src/v2/plugins/tool-meridian/needles/permission.js";
import type {
  ToolDefinition,
  ToolTurnQi,
} from "../../../src/v2/plugins/tool-meridian/types.js";
import { DEFAULT_PERMISSION_TIMEOUT_MS } from "../../../src/v2/runtime/permission-gate.js";
import { createToolMeridianPlugin } from "../../../src/v2/plugins/tool-meridian/index.js";
import { createBasePlugin } from "../../../src/v2/plugins/base/index.js";
import { ScriptedPermission } from "../support/loader-harness.js";
import { factoryC, makeKernelHarness } from "../support/kernel-harness.js";

function toolCall(over: Partial<LlmToolCallContent> = {}): LlmToolCallContent {
  return {
    type: "tool_call",
    id: "tc-1",
    name: "bash",
    input: { command: "ls" },
    ...over,
  };
}

function makeTool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "bash",
    description: "bash fake",
    inputSchema: { type: "object", properties: {} },
    readOnly: false,
    execute: vi.fn(async () => ({ content: "ok" })),
    ...over,
  };
}

/** 造一个绑定真实投影总线的工具脉气；tool/outcome 按用例需要预置。 */
function makeNeedleQi(
  bus: ProjectionBus,
  state: {
    tool?: ToolDefinition;
    outcome?: ToolOutcome;
    call?: LlmToolCallContent;
    signal?: AbortSignal;
  },
): ToolTurnQi {
  const zang = factoryC({ projection: bus }).zang;
  return {
    messages: [],
    turn: {
      id: "turn-p",
      state: "running",
      abort: state.signal ?? new AbortController().signal,
    },
    step: { index: 1 },
    zang,
    results: [],
    toolExecution: {
      call: state.call ?? toolCall(),
      ...(state.tool ? { tool: state.tool } : {}),
      ...(state.outcome ? { outcome: state.outcome } : {}),
    },
  } as unknown as ToolTurnQi;
}

/** 跑一次针并返回探针：next 调用次数、投影留痕、询问留痕、抛出的错误。 */
async function runNeedle(
  qi: ToolTurnQi,
  permission: ScriptedPermission,
  opts: {
    permissionTimeoutMs?: number;
    now?: () => number;
    detailMaxChars?: number;
  } = {},
): Promise<{ nextCount: number; thrown: unknown; finished: ProjectionEvents["toolCallFinished"][]; prompts: ScriptedPermission["calls"]; status: TurnState[] }> {
  const bus = qi.zang.projection as ProjectionBus;
  const finished: ProjectionEvents["toolCallFinished"][] = [];
  bus.subscribe("toolCallFinished", (p) => finished.push(p));
  // β2：留痕 statusChanged 迁移序列，锁 waiting_permission 往返纪律。
  const status: TurnState[] = [];
  bus.subscribe("statusChanged", (p) => status.push(p.state));

  const next = vi.fn(async () => {});
  const handler = createPermissionNeedle({
    permission,
    ...(opts.permissionTimeoutMs !== undefined
      ? { permissionTimeoutMs: opts.permissionTimeoutMs }
      : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.detailMaxChars !== undefined ? { detailMaxChars: opts.detailMaxChars } : {}),
  });

  let thrown: unknown;
  try {
    await handler(qi, next);
  } catch (error) {
    thrown = error;
  }
  return { nextCount: next.mock.calls.length, thrown, finished, prompts: permission.calls, status };
}

describe("v2 工具脉 权限经 short-circuit 针", () => {
  it("只读工具零摩擦：不询问、直接放行，且不调 classify", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const classify = vi.fn(() => "dangerous" as ToolRiskLevel);
    const qi = makeNeedleQi(bus, { tool: makeTool({ name: "read_file", readOnly: true, classify }) });
    const permission = new ScriptedPermission();

    const r = await runNeedle(qi, permission);

    expect(r.nextCount).toBe(1);
    expect(r.prompts).toHaveLength(0);
    expect(classify).not.toHaveBeenCalled();
    expect(qi.toolExecution.outcome).toBeUndefined();
  });

  it("claim 已收口（未知工具）：针不干预，放行给下游 no-op + record", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const outcome: ToolOutcome = {
      toolCallId: "tc-1",
      name: "ghost",
      content: "Unknown tool: ghost",
      isError: true,
    };
    const qi = makeNeedleQi(bus, { outcome, call: toolCall({ name: "ghost" }) });
    const permission = new ScriptedPermission();

    const r = await runNeedle(qi, permission);

    expect(r.nextCount).toBe(1);
    expect(r.prompts).toHaveLength(0);
    // 认领结果不被权限针覆盖。
    expect(qi.toolExecution.outcome).toBe(outcome);
  });

  it("无 tool 且无 outcome（装配错误）：放行，交给 guardedExecute loud fail", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeNeedleQi(bus, {});
    const permission = new ScriptedPermission();

    const r = await runNeedle(qi, permission);

    expect(r.nextCount).toBe(1);
    expect(r.prompts).toHaveLength(0);
  });

  it("dangerous 硬拒绝：不询问、不调 next，针自带收口（results + Finished 配对）", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeNeedleQi(bus, {
      tool: makeTool({ classify: () => "dangerous" }),
    });
    const permission = new ScriptedPermission(); // 空队列：真发询问会 loud fail

    const r = await runNeedle(qi, permission);

    expect(r.prompts).toHaveLength(0);
    expect(r.nextCount).toBe(0);
    expect(r.thrown).toBeUndefined();
    expect(qi.toolExecution.outcome).toMatchObject({
      toolCallId: "tc-1",
      name: "bash",
      isError: true,
      metadata: { reason: "dangerous_denied", risk: "dangerous" },
    });
    expect(qi.toolExecution.outcome?.content).toMatch(/^Permission denied: /);
    // transcript 配对：short-circuit 跳过 record 段，但 results 里仍有同 id outcome。
    expect(qi.results).toHaveLength(1);
    expect(qi.results?.[0].toolCallId).toBe("tc-1");
    expect(r.finished).toEqual([
      {
        toolCallId: "tc-1",
        name: "bash",
        isError: true,
        outputBytes: expect.any(Number),
        redacted: false,
        truncated: false,
      },
    ]);
  });

  it("非只读工具 classify=read_only：自动放行不询问（bash 只读子命令路径）", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeNeedleQi(bus, {
      tool: makeTool({ readOnly: false, classify: () => "read_only" }),
    });
    const permission = new ScriptedPermission();

    const r = await runNeedle(qi, permission);

    expect(r.nextCount).toBe(1);
    expect(r.prompts).toHaveLength(0);
    expect(qi.toolExecution.risk).toBe("read_only");
  });

  it("workspace_write + deny：一次询问后 short-circuit，reason=user_denied 且配对完整", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeNeedleQi(bus, {
      tool: makeTool({ classify: () => "workspace_write" }),
    });
    const permission = new ScriptedPermission(["deny"]);

    const r = await runNeedle(qi, permission);

    expect(r.prompts).toHaveLength(1);
    expect(r.prompts[0]).toMatchObject({
      kind: "tool_confirm",
      tool: "bash",
      risk: "workspace_write",
    });
    expect(r.nextCount).toBe(0);
    expect(qi.toolExecution.outcome?.metadata).toMatchObject({
      reason: "user_denied",
      risk: "workspace_write",
    });
    expect(qi.results?.[0].toolCallId).toBe("tc-1");
    expect(r.finished).toHaveLength(1);
  });

  it("workspace_write + allow-once：本次放行，再次调用仍然询问（不写记忆集）", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const permission = new ScriptedPermission(["allow-once", "deny"]);
    const tool = makeTool({ classify: () => "workspace_write" });

    const qi1 = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-1" }) });
    const r1 = await runNeedle(qi1, permission);
    expect(r1.nextCount).toBe(1);

    const qi2 = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-2" }) });
    const r2 = await runNeedle(qi2, permission);
    // 第二次仍发出询问并被 deny：allow-once 没有任何跨调用记忆。
    expect(r2.prompts).toHaveLength(2);
    expect(r2.nextCount).toBe(0);
    expect(qi2.results?.[0].toolCallId).toBe("tc-2");
  });

  it("workspace_write + allow-always：首次询问后入进程内 Set，同名工具后续零询问", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    // 同一个针实例持有 allow-always 集合，两次调用复用它。
    const permission = new ScriptedPermission(["allow-always"]);
    const handler = createPermissionNeedle({ permission });
    const next = vi.fn(async () => {});
    const tool = makeTool({ classify: () => "workspace_write" });

    const qi1 = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-1" }) });
    await handler(qi1, next);
    const qi2 = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-2" }) });
    await handler(qi2, next);

    expect(permission.calls).toHaveLength(1);
    expect(next).toHaveBeenCalledTimes(2);
    // 记忆集免问路径同样不产生拒绝 outcome。
    expect(qi1.toolExecution.outcome).toBeUndefined();
    expect(qi2.toolExecution.outcome).toBeUndefined();
  });

  it("network_or_external 不可降级：allow-always 也不入集，第二次调用照样询问", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const permission = new ScriptedPermission(["allow-always", "deny"]);
    const handler = createPermissionNeedle({ permission });
    const next = vi.fn(async () => {});
    const tool = makeTool({ classify: () => "network_or_external" });

    const qi1 = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-1" }) });
    await handler(qi1, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(permission.calls[0]).toMatchObject({ risk: "network_or_external" });

    const qi2 = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-2" }) });
    await handler(qi2, next);

    // 第二次询问真实发生且被 deny：网络级每次必问，allow-always 对它无效。
    expect(permission.calls).toHaveLength(2);
    expect(next).toHaveBeenCalledTimes(1);
    expect(qi2.toolExecution.outcome?.metadata).toMatchObject({
      reason: "user_denied",
      risk: "network_or_external",
    });
  });

  it("非只读且无 classify：保守按 workspace_write 发起询问", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeNeedleQi(bus, {
      tool: makeTool({ readOnly: false, classify: undefined }),
    });
    const permission = new ScriptedPermission(["allow-once"]);

    const r = await runNeedle(qi, permission);

    expect(r.prompts[0]).toMatchObject({ kind: "tool_confirm", risk: "workspace_write" });
    expect(r.nextCount).toBe(1);
    expect(qi.toolExecution.risk).toBe("workspace_write");
  });

  it("询问挂起期间 turn 被 abort：网关回 deny 时针转抛 MeridianAbortError，不写拒绝结果", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const ac = new AbortController();
    ac.abort();
    const qi = makeNeedleQi(bus, {
      tool: makeTool({ classify: () => "workspace_write" }),
      signal: ac.signal,
    });
    // 复刻 PermissionGate 的 abort 语义：信号 abort 时以 deny 收口而非抛错。
    const permission = new ScriptedPermission(["deny"]);

    const r = await runNeedle(qi, permission);

    expect(r.thrown).toBeInstanceOf(MeridianAbortError);
    expect(r.nextCount).toBe(0);
    // 中断不是拒绝：不能留下 tool_result 让 turn 假跑完。
    expect(qi.toolExecution.outcome).toBeUndefined();
    expect(qi.results).toEqual([]);
    expect(r.finished).toHaveLength(0);
  });

  it("超时未应答与人工拒绝可区分：耗时超阈值记 permission_timeout，否则 user_denied", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const tool = makeTool({ classify: () => "workspace_write" });

    // 场景一：注入时钟让 await 前后跨度 6s，阈值 1s → 超时。
    const qiTimeout = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-t" }) });
    const ticks = [0, 6_000];
    const rTimeout = await runNeedle(qiTimeout, new ScriptedPermission(["deny"]), {
      permissionTimeoutMs: 1_000,
      now: () => ticks.shift() ?? 0,
    });
    expect(qiTimeout.toolExecution.outcome?.metadata?.reason).toBe("permission_timeout");
    expect(rTimeout.nextCount).toBe(0);

    // 场景二：同阈值下即时应答 → 人工拒绝。
    const qiDeny = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-d" }) });
    const rDeny = await runNeedle(qiDeny, new ScriptedPermission(["deny"]), {
      permissionTimeoutMs: 1_000,
      now: () => 0,
    });
    expect(qiDeny.toolExecution.outcome?.metadata?.reason).toBe("user_denied");
    expect(rDeny.nextCount).toBe(0);
  });

  it("问句文案：工具 describeConfirm 优先；缺省用工具名+入参 JSON，超长入参被截断", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const withFormatter = makeTool({
      classify: () => "workspace_write",
      describeConfirm: (input) => ({
        title: "bash 写操作确认",
        detail: `将执行：${(input as { command: string }).command}`,
      }),
    });
    const qi1 = makeNeedleQi(bus, { tool: withFormatter });
    const p1 = new ScriptedPermission(["deny"]);
    await runNeedle(qi1, p1);
    expect(p1.calls[0]).toMatchObject({
      title: "bash 写操作确认",
      detail: "将执行：ls",
    });

    const plain = makeTool({ name: "edit", classify: () => "workspace_write" });
    const qi2 = makeNeedleQi(bus, {
      tool: plain,
      call: toolCall({ name: "edit", input: { content: "x".repeat(100) } }),
    });
    const p2 = new ScriptedPermission(["deny"]);
    await runNeedle(qi2, p2, { detailMaxChars: 10 });
    const prompt = p2.calls[0];
    if (prompt.kind !== "tool_confirm") throw new Error("应为 tool_confirm 询问");
    expect(prompt.title).toContain("edit");
    expect(prompt.detail).toContain("已截断");
    expect(prompt.detail.length).toBeLessThan(200);
  });

  it("阈值常量与 PermissionGate 的 5 分钟默认超时镜像一致（防两处漂移）", () => {
    expect(PERMISSION_NEEDLE_TIMEOUT_MS).toBe(DEFAULT_PERMISSION_TIMEOUT_MS);
    expect(PERMISSION_NEEDLE_TIMEOUT_MS).toBe(5 * 60_000);
  });

  it("装配：针挂在 tool 脉 before:guardedExecute 穴道，kind=short-circuit，属主 tool-meridian", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      const added: unknown[] = [];
      kernel.events.subscribe("meridian:needle:added", (p) => added.push(p));
      await kernel.mount(createBasePlugin());
      await kernel.mount(
        createToolMeridianPlugin({ kernel, permission: new ScriptedPermission() }),
      );

      expect(added).toContainEqual({
        meridian: "tool",
        point: "before:guardedExecute",
        kind: "short-circuit",
        plugin: "tool-meridian",
      });
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });

  // ── β2 waiting_permission 状态往返（关闭 α3 挂账）──────────────────────
  it("状态迁移：真实询问 → allow-once 投影 waiting_permission→running，气状态同步回 running", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeNeedleQi(bus, {
      tool: makeTool({ classify: () => "workspace_write" }),
    });
    const r = await runNeedle(qi, new ScriptedPermission(["allow-once"]));

    expect(r.status).toEqual(["waiting_permission", "running"]);
    expect(qi.turn.state).toBe("running");
    expect(r.nextCount).toBe(1);
  });

  it("状态迁移：deny/超时同样先回 running 再 short-circuit（拒绝不是 turn 失败）", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeNeedleQi(bus, {
      tool: makeTool({ classify: () => "workspace_write" }),
    });
    const r = await runNeedle(qi, new ScriptedPermission(["deny"]));

    expect(r.status).toEqual(["waiting_permission", "running"]);
    expect(qi.turn.state).toBe("running");
    expect(r.nextCount).toBe(0);
    expect(qi.toolExecution.outcome?.metadata?.reason).toBe("user_denied");
  });

  it("状态迁移：询问挂起时 abort 只发 waiting_permission、绝不伪恢复 running，转抛中断", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const ac = new AbortController();
    ac.abort();
    const qi = makeNeedleQi(bus, {
      tool: makeTool({ classify: () => "workspace_write" }),
      signal: ac.signal,
    });
    const r = await runNeedle(qi, new ScriptedPermission(["deny"]));

    // 序列停在 waiting：终态 aborting 由 turn-runner 的 finish() 收口，不经过权限针。
    expect(r.status).toEqual(["waiting_permission"]);
    expect(qi.turn.state).toBe("waiting_permission");
    expect(r.thrown).toBeInstanceOf(MeridianAbortError);
    expect(r.nextCount).toBe(0);
  });

  it("状态迁移：自动放行路径（只读/read_only/dangerous/allow-always 记忆）零状态事件", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();

    const readOnly = makeNeedleQi(bus, {
      tool: makeTool({ name: "read_file", readOnly: true }),
      call: toolCall({ name: "read_file" }),
    });
    expect((await runNeedle(readOnly, new ScriptedPermission())).status).toEqual([]);

    const dangerous = makeNeedleQi(bus, {
      tool: makeTool({ classify: () => "dangerous" }),
      call: toolCall({ id: "tc-2" }),
    });
    expect((await runNeedle(dangerous, new ScriptedPermission())).status).toEqual([]);

    // allow-always 记忆命中后不再询问，也不产生状态往返。
    const permission = new ScriptedPermission(["allow-always"]);
    const handler = createPermissionNeedle({ permission });
    const next = vi.fn(async () => {});
    const tool = makeTool({ classify: () => "workspace_write" });
    // 测试级订阅共享总线：runNeedle 内部会另造针实例（allowAlways 记忆不共享），
    // 故这里两次调用都走同一个外部 handler，才能验证"第二次免问零事件"。
    const statusAll: TurnState[] = [];
    bus.subscribe("statusChanged", (p) => statusAll.push(p.state));
    const qi1 = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-3" }) });
    await handler(qi1, next);
    const qi2 = makeNeedleQi(bus, { tool, call: toolCall({ id: "tc-4" }) });
    await handler(qi2, next);
    // 两次调用合计只有第一次询问的一对迁移，第二次免问零事件。
    expect(statusAll).toEqual(["waiting_permission", "running"]);
    expect(next).toHaveBeenCalledTimes(2);
  });
});
