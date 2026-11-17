/**
 * timing 聚合器单测：段栈 LIFO 配对、根中脉收口、工具/usage 聚合、有界淘汰。
 * 时钟全部用可变注入，durationMs 断言不依赖真实调度延迟。
 */
import { describe, expect, it } from "vitest";
import { TypedEventBus } from "../../../src/v2/kernel/index.js";
import type { ProjectionEvents } from "../../../src/v2/contract/events.js";
import {
  TIMING_TOLERANCE_MS,
  createTimingCoordinator,
} from "../../../src/v2/plugins/observability/timing.js";
import type { TurnContext } from "../../../src/v2/plugins/observability/types.js";

/** 可变时钟夹具：读 now() 拿当前值，tick(n) 推进。 */
function mutableClock(start = 1000): { now: () => number; tick: (ms: number) => void } {
  let t = start;
  return { now: () => t, tick: (ms) => void (t += ms) };
}

function setup(turnId = "turn-1") {
  const clock = mutableClock();
  const bus = new TypedEventBus<ProjectionEvents>();
  const turnContext: TurnContext = { currentTurnId: turnId };
  const timing = createTimingCoordinator({ bus, turnContext, now: clock.now });
  return { clock, bus, turnContext, timing };
}

describe("v2 observability timing 段配对", () => {
  it("嵌套经络按 LIFO 逆序匹配同名 meridian+slot，durationMs 取各自墙钟差", () => {
    const { clock, timing } = setup();

    timing.onSegmentEnter({ meridian: "ren", slot: "mou" }); // t=1000
    clock.tick(10);
    timing.onSegmentEnter({ meridian: "tool", slot: "claim" }); // t=1010
    clock.tick(20);
    timing.onSegmentLeave({ meridian: "tool", slot: "claim" }); // t=1030，20ms
    clock.tick(40);
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" }); // t=1070，70ms

    const record = timing.getTimeline("turn-1");
    expect(record?.segments).toEqual([
      { meridian: "tool", slot: "claim", durationMs: 20 },
      { meridian: "ren", slot: "mou", durationMs: 70 },
    ]);
  });

  it("同槽重入保留多条记录；无活动 turn 的机制事件不记账", () => {
    const { timing, turnContext } = setup();

    timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    expect(timing.getTimeline("turn-1")?.segments).toHaveLength(2);

    // 启动期等无 turn 场景：静默丢弃，不建桶。
    turnContext.currentTurnId = undefined;
    timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    expect(timing.listTimelines().map((r) => r.turnId)).toEqual(["turn-1"]);

    // 防御分支：无配对的 leave 不建桶（桶只在 enter 时创建），查无此 turn。
    turnContext.currentTurnId = "turn-2";
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    expect(timing.getTimeline("turn-2")).toBeUndefined();
  });
});

describe("v2 observability timing 根中脉收口", () => {
  it("只在 depth===1 的 run:end 发 turnTimeline，多 step 逐版累计", () => {
    const { clock, bus, timing } = setup();
    const frames: ProjectionEvents["turnTimeline"][] = [];
    bus.subscribe("turnTimeline", (payload) => frames.push(payload));

    // step 1：一个段 + 根收口。
    timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
    clock.tick(100);
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    timing.onRunEnd({ meridian: "ren", depth: 2, durationMs: 30, aborted: false }); // 嵌套不收口
    timing.onRunEnd({ meridian: "ren", depth: 1, durationMs: 100, aborted: false });

    expect(frames).toHaveLength(1);
    expect(frames[0].segments).toHaveLength(1);

    // step 2：再跑一个段，第二版是累计快照（两段都在）。
    timing.onSegmentEnter({ meridian: "ren", slot: "cai" });
    clock.tick(50);
    timing.onSegmentLeave({ meridian: "ren", slot: "cai" });
    timing.onRunEnd({ meridian: "ren", depth: 1, durationMs: 150, aborted: false });

    expect(frames).toHaveLength(2);
    expect(frames[1].segments.map((s) => s.slot)).toEqual(["mou", "cai"]);
    expect(frames[1].turnId).toBe("turn-1");
  });

  it("段耗时之和与 run:end durationMs 交叉校验落在容差内（发射同步发生在 onRunEnd 调用栈）", () => {
    const { clock, bus, timing } = setup();
    let emittedDuringCall = false;
    bus.subscribe("turnTimeline", () => {
      emittedDuringCall = true;
    });

    timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
    clock.tick(80);
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    timing.onSegmentEnter({ meridian: "ren", slot: "cai" });
    clock.tick(20);
    timing.onSegmentLeave({ meridian: "ren", slot: "cai" });
    timing.onRunEnd({ meridian: "ren", depth: 1, durationMs: 100, aborted: false });

    // 同步发射是"先于 turnComplete"顺序保证的机制基础（turn-runner 在同一调用栈先 run:end 后 complete）。
    expect(emittedDuringCall).toBe(true);
    const sum = timing.getTimeline("turn-1")!.segments.reduce((n, s) => n + s.durationMs, 0);
    expect(Math.abs(sum - 100)).toBeLessThanOrEqual(TIMING_TOLERANCE_MS);
  });

  it("无模型调用的 turn 发出的时间线不带 usage 键", () => {
    const { bus, timing } = setup();
    const frames: ProjectionEvents["turnTimeline"][] = [];
    bus.subscribe("turnTimeline", (payload) => frames.push(payload));

    // 真实 turn 必先经历段进出（建桶），测试照此顺序铺陈。
    timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    timing.onRunEnd({ meridian: "ren", depth: 1, durationMs: 1, aborted: false });

    expect(frames[0].usage).toBeUndefined();
  });
});

describe("v2 observability timing 工具与 usage", () => {
  it("工具起止按 toolCallId 配对，finished 缺 started 也能成条", () => {
    const { clock, timing } = setup();

    // 先经段进出建立 turn 桶（生产中段事件必然先于工具事件）。
    timing.onSegmentEnter({ meridian: "tool", slot: "claim" });
    timing.onToolStarted({ toolCallId: "c1", name: "bash" });
    clock.tick(30);
    timing.onToolFinished({ toolCallId: "c1", name: "bash", isError: false });
    timing.onSegmentLeave({ meridian: "tool", slot: "claim" });
    // started 缺失（极端乱序/订阅晚注册）：不丢观测，duration 归零。
    timing.onToolFinished({ toolCallId: "c2", name: "read_file", isError: true });

    const runs = timing.getTimeline("turn-1")?.toolRuns ?? [];
    expect(runs).toEqual([
      { name: "bash", durationMs: 30, isError: false },
      { name: "read_file", durationMs: 0, isError: true },
    ]);
  });

  it("多轮模型请求的 usage 逐档累加进同一 turn", () => {
    const { bus, timing } = setup();
    const frames: ProjectionEvents["turnTimeline"][] = [];
    bus.subscribe("turnTimeline", (payload) => frames.push(payload));

    timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
    timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    timing.onUsage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 });
    timing.onUsage({ inputTokens: 200, outputTokens: 80, totalTokens: 280 });
    timing.onRunEnd({ meridian: "ren", depth: 1, durationMs: 10, aborted: false });

    expect(frames[0].usage).toEqual({ inputTokens: 300, outputTokens: 130, totalTokens: 430 });
  });
});

describe("v2 observability timing 有界留存", () => {
  it("最多留存 10 个 turn，超出淘汰最老；dispose 清空", () => {
    const clock = mutableClock();
    const bus = new TypedEventBus<ProjectionEvents>();
    const turnContext: TurnContext = {};
    const timing = createTimingCoordinator({ bus, turnContext, now: clock.now });

    for (let i = 0; i < 11; i++) {
      turnContext.currentTurnId = `turn-${i}`;
      timing.onSegmentEnter({ meridian: "ren", slot: "mou" });
      timing.onSegmentLeave({ meridian: "ren", slot: "mou" });
    }

    const records = timing.listTimelines();
    expect(records).toHaveLength(10);
    expect(records.map((r) => r.turnId)).not.toContain("turn-0");
    expect(records[records.length - 1].turnId).toBe("turn-10");
    expect(timing.getTimeline("turn-0")).toBeUndefined();

    timing.dispose();
    expect(timing.listTimelines()).toEqual([]);
  });
});
