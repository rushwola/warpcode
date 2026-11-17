/**
 * debug 脏腑单测：环形缓冲 seq/淘汰/gap、turn 状态镜像、四种 query、
 * replayToBus 重入守卫、dispose 退订。
 *
 * 支架：真实内核（assembly query 要读 listMounted）+ 真实投影总线 + 内存 sessions，
 * TopologyMirror 不接内核事件（接线在插件 index），由测试手工 add 以覆盖镜像补 kind 路径。
 */
import { describe, expect, it } from "vitest";
import { TypedEventBus } from "../../../src/v2/kernel/index.js";
import type { ProjectionEvents } from "../../../src/v2/contract/events.js";
import { createDebugZang, type DebugZang } from "../../../src/v2/plugins/observability/debug-zang.js";
import { TopologyMirror } from "../../../src/v2/plugins/observability/bridge.js";
import { createTimingCoordinator, type TimingCoordinator } from "../../../src/v2/plugins/observability/timing.js";
import type {
  DebugQueryKind,
  TurnContext,
} from "../../../src/v2/plugins/observability/types.js";
import { createSessionsZang, type SessionsZang } from "../../../src/v2/plugins/core-zang/sessions.js";
import { construct, makeKernelHarness } from "../support/kernel-harness.js";
import type { Kernel } from "../../../src/v2/kernel/index.js";
import type { LlmMessage } from "../../../src/llm/provider.js";

/** 组装一个挂着 projection + sessions 的 debug 脏腑（环容量可调）。 */
async function makeDebug(ringSize = 512): Promise<{
  kernel: Kernel;
  projection: TypedEventBus<ProjectionEvents>;
  debug: DebugZang;
  turnContext: TurnContext;
  topology: TopologyMirror;
  sessions: SessionsZang;
  timing: TimingCoordinator;
}> {
  const { kernel, projection } = await makeKernelHarness();
  const sessions = construct(createSessionsZang());
  const turnContext: TurnContext = {};
  const topology = new TopologyMirror();
  const timing = createTimingCoordinator({ bus: projection, turnContext });
  const debug = construct(
    createDebugZang({ kernel, ringSize, turnContext, topology, timing, now: () => 1000 }),
    { projection, sessions },
  );
  return { kernel, projection, debug, turnContext, topology, sessions, timing };
}

describe("v2 observability debug-zang 环形缓冲", () => {
  it("投影帧进环打单调 seq（从 1 起），event 名与 payload 原样留存", async () => {
    const { projection, debug } = await makeDebug();

    projection.emit("textDelta", { text: "甲" });
    projection.emit("textDelta", { text: "乙" });

    const result = debug.replay(0);
    expect(result.gap).toBe(false);
    if (result.gap) return;
    expect(result.events.map((f) => f.seq)).toEqual([1, 2]);
    expect(result.events.map((f) => f.event)).toEqual(["textDelta", "textDelta"]);
    expect(result.events[1].payload).toEqual({ text: "乙" });
  });

  it("容量淘汰最老帧；afterSeq 落在淘汰区给 gap，否则只回更新帧", async () => {
    const { projection, debug } = await makeDebug(3);

    for (let i = 1; i <= 6; i++) projection.emit("textDelta", { text: `f${i}` });

    const whole = debug.replay(0);
    expect(whole.gap).toBe(false);
    if (!whole.gap) {
      expect(whole.events.map((f) => f.seq)).toEqual([4, 5, 6]);
    }

    // afterSeq=2 早于最老存活 seq=4：增量补洞无望，回 gap。
    const gap = debug.replay(2);
    expect(gap).toEqual({ gap: true, oldestSeq: 4 });

    // afterSeq=4 存活：只回严格大于它的帧。
    const slice = debug.replay(4);
    expect(slice.gap).toBe(false);
    if (!slice.gap) expect(slice.events.map((f) => f.seq)).toEqual([5, 6]);

    // afterSeq 等于最新 seq：没有新帧但不是 gap。
    const tail = debug.replay(6);
    expect(tail).toEqual({ gap: false, events: [] });
  });

  it("空环的两种查询都回空切片而非 gap；容量非正在构造期 loud fail", async () => {
    const { debug } = await makeDebug();
    expect(debug.replay(0)).toEqual({ gap: false, events: [] });
    expect(debug.replay(99)).toEqual({ gap: false, events: [] });

    const { projection } = await makeKernelHarness();
    expect(() =>
      construct(
        createDebugZang({
          kernel: { listMounted: () => [] } as unknown as Kernel,
          ringSize: 0,
          turnContext: {},
          topology: new TopologyMirror(),
          timing: createTimingCoordinator({ bus: projection, turnContext: {} }),
        }),
        { projection, sessions: construct(createSessionsZang()) },
      ),
    ).toThrow(/环形缓冲容量必须为正数/);
  });
});

describe("v2 observability debug-zang turn 状态镜像", () => {
  it("turnStarted/statusChanged/turnComplete/turnError 驱动镜像，新 turn 重置 lastError", async () => {
    const { projection, debug } = await makeDebug();
    const q = () => {
      const r = debug.query("turnState");
      if (!r.available || r.query !== "turnState") throw new Error("回程形状错误");
      return r.turn;
    };

    expect(q().state).toBe("idle");

    projection.emit("turnStarted", { turnId: "t1" });
    expect(q()).toMatchObject({ state: "running", currentTurnId: "t1" });

    projection.emit("statusChanged", { state: "waiting_permission" });
    expect(q().state).toBe("waiting_permission");

    projection.emit("turnComplete", { turnId: "t1", reason: "normal" });
    expect(q().state).toBe("done");

    // 契约：turnError 的 error 在发射点已归一化为 {name,message}（导线 JSON 安全）。
    projection.emit("turnError", {
      turnId: "t1",
      error: { name: "Error", message: "炸了" },
    });
    expect(q().state).toBe("error");
    expect(q().lastError).toEqual({ name: "Error", message: "炸了" });

    // 新 turn 开始：错误痕迹清空、状态回到 running。
    projection.emit("turnStarted", { turnId: "t2" });
    const fresh = q();
    expect(fresh.state).toBe("running");
    expect(fresh.currentTurnId).toBe("t2");
    expect(fresh.lastError).toBeUndefined();
  });
});

describe("v2 observability debug-zang 四种 query", () => {
  it("messages：缺省取当前 turn、显式 turnId 优先、无活动 turn 给 null 空信封", async () => {
    const { projection, debug, sessions } = await makeDebug();
    const msg: LlmMessage = { role: "user", content: [{ type: "text", text: "你好" }] };

    // 尚无活动 turn：null 信封，不抛错。
    expect(debug.query("messages")).toEqual({
      available: true,
      query: "messages",
      turnId: null,
      messages: [],
    });

    projection.emit("turnStarted", { turnId: "t1" });
    sessions.append("t1", msg);

    // 缺省取当前 turn。
    const current = debug.query("messages");
    expect(current).toEqual({
      available: true,
      query: "messages",
      turnId: "t1",
      messages: [msg],
    });

    // 显式 turnId 优先于当前 turn；未知 turn 走 sessions 的空数组降级。
    const other = debug.query("messages", "turn-unknown");
    expect(other).toEqual({
      available: true,
      query: "messages",
      turnId: "turn-unknown",
      messages: [],
    });
  });

  it("timeline：投影工具帧喂入聚合器后按 turn 读回", async () => {
    const { projection, debug, timing } = await makeDebug();

    projection.emit("turnStarted", { turnId: "t1" });
    // 内核侧段事件在生产里由插件 index 喂给 timing；单测直接经聚合器建桶。
    timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    projection.emit("toolCallStarted", { toolCallId: "c1", name: "bash" });
    projection.emit("toolCallFinished", {
      toolCallId: "c1",
      name: "bash",
      isError: false,
      outputBytes: 10,
      redacted: false,
      truncated: false,
    });

    const result = debug.query("timeline");
    if (!result.available || result.query !== "timeline") throw new Error("回程形状错误");
    expect(result.timelines).toHaveLength(1);
    expect(result.timelines[0].turnId).toBe("t1");
    expect(result.timelines[0].toolRuns.map((r) => r.name)).toEqual(["bash"]);
  });

  it("assembly：从 listMounted 的 label 重建经络/槽位/针，针 kind 查镜像、缺省 unknown", async () => {
    const { kernel, debug, topology } = await makeDebug();

    const plugA = kernel.createPlugin("plug-a", (ctx) => {
      ctx.defineMeridian("m-test", ["s1"]);
      ctx.segment("m-test", "s1", async () => {});
      ctx.on("m-test", "before:s1", { kind: "observe" }, async (_qi, next) => {
        await next();
      });
    });
    const plugB = kernel.createPlugin("plug-b", (ctx) => {
      // 接管同经络的槽位：replaced 应为 true；针不进镜像 → kind unknown。
      ctx.replaceSegment("m-test", "s1", async () => {});
      ctx.on("m-test", "after:s1", { kind: "wrap" }, async (_qi, next) => {
        await next();
      });
    });
    await kernel.mount(plugA);
    await kernel.mount(plugB);
    topology.add({ meridian: "m-test", point: "before:s1", kind: "observe", plugin: "plug-a" });

    const result = debug.query("assembly");
    if (!result.available || result.query !== "assembly") throw new Error("回程形状错误");
    const { assembly } = result;
    expect(assembly.generatedAt).toBe(1000);

    const a = assembly.plugins.find((p) => p.name === "plug-a");
    const b = assembly.plugins.find((p) => p.name === "plug-b");
    expect(a?.meridians).toEqual(["m-test"]);
    expect(a?.segments).toContainEqual({ meridian: "m-test", slot: "s1", replaced: false });
    expect(a?.needles).toContainEqual({ meridian: "m-test", point: "before:s1" });
    expect(b?.segments).toContainEqual({ meridian: "m-test", slot: "s1", replaced: true });
    // 资源计数覆盖全部 effect（含未归类 label 的前向兼容面）。
    expect((a?.resourceCount ?? 0) >= 3).toBe(true);

    const meridian = assembly.meridians.find((m) => m.name === "m-test");
    expect(meridian?.ownerPlugin).toBe("plug-a");
    expect(meridian?.slots).toEqual(["s1"]);
    expect(meridian?.needles).toContainEqual({
      point: "before:s1",
      kind: "observe",
      plugin: "plug-a",
    });
    expect(meridian?.needles).toContainEqual({
      point: "after:s1",
      kind: "unknown",
      plugin: "plug-b",
    });
  });

  it("未接线的 query kind 走穷尽守卫 loud fail", async () => {
    const { debug } = await makeDebug();
    expect(() => debug.query("nope" as DebugQueryKind)).toThrow(/未知 debugQuery 类型/);
  });
});

describe("v2 observability debug-zang 重放与生命周期", () => {
  it("replayToBus：同步重放帧不二次进环、不污染计时，gap 时一帧不发", async () => {
    const { projection, debug, timing } = await makeDebug(8);
    const seen: string[] = [];
    projection.subscribe("textDelta", (p) => seen.push(p.text));

    projection.emit("textDelta", { text: "live-1" });
    projection.emit("textDelta", { text: "live-2" });

    const result = debug.replayToBus(projection, 0);
    expect(result.gap).toBe(false);
    // 重放两帧到达订阅者。
    expect(seen).toEqual(["live-1", "live-2", "live-1", "live-2"]);
    // 环没有被重放帧撑大：仍是两帧。
    const ring = debug.replay(0);
    if (ring.gap) throw new Error("不应 gap");
    expect(ring.events).toHaveLength(2);

    // 新事件 seq 接在 2 之后，证明重放没消耗 seq。
    projection.emit("textDelta", { text: "live-3" });
    const ring2 = debug.replay(0);
    if (ring2.gap) throw new Error("不应 gap");
    expect(ring2.events.at(-1)?.seq).toBe(3);

    // 重放期间计时喂数订阅静默：toolCallFinished 重放不产生第二条工具记录。
    projection.emit("turnStarted", { turnId: "t1" });
    timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    projection.emit("toolCallFinished", {
      toolCallId: "c1",
      name: "bash",
      isError: false,
      outputBytes: 1,
      redacted: false,
      truncated: false,
    });
    const before = debug.query("timeline");
    if (!before.available || before.query !== "timeline") throw new Error("回程形状错误");
    const runsBefore = before.timelines[0]?.toolRuns.length ?? 0;
    expect(runsBefore).toBe(1);
    debug.replayToBus(projection, 0);
    const after = debug.query("timeline");
    if (!after.available || after.query !== "timeline") throw new Error("回程形状错误");
    expect(after.timelines[0]?.toolRuns.length).toBe(1);

    // gap：环容量 8，此前共入环 5 帧（3 textDelta + turnStarted + toolCallFinished），
    // 再补 7 帧共 12 帧，最老存活是 seq 5，afterSeq=1 必然 gap。
    for (let i = 0; i < 7; i++) projection.emit("textDelta", { text: `x${i}` });
    const gapResult = debug.replayToBus(projection, 1);
    expect(gapResult).toMatchObject({ gap: true, oldestSeq: 5 });
  });

  it("dispose 后投影订阅全退：环不再增长、镜像冻结", async () => {
    const { projection, debug } = await makeDebug();

    projection.emit("turnStarted", { turnId: "t1" });
    debug.dispose();

    projection.emit("textDelta", { text: "post-dispose" });
    projection.emit("turnStarted", { turnId: "t2" });

    const ring = debug.replay(0);
    if (ring.gap) throw new Error("不应 gap");
    expect(ring.events.some((f) => f.event === "textDelta")).toBe(false);
    const state = debug.query("turnState");
    if (!state.available || state.query !== "turnState") throw new Error("回程形状错误");
    expect(state.turn.currentTurnId).toBe("t1");
  });
});
