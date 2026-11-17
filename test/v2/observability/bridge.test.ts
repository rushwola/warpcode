/**
 * bridge 单测：内核机制事件 → 投影事件的翻译规则表逐条核对（spec §4.2）。
 * 总线用真实 TypedEventBus，断言聚焦"发什么、不发什么、补什么字段"。
 */
import { describe, expect, it, vi } from "vitest";
import { TypedEventBus } from "../../../src/v2/kernel/index.js";
import type {
  ProjectionEvents,
  ProjectionBus,
} from "../../../src/v2/contract/events.js";
import { createBridge, TopologyMirror } from "../../../src/v2/plugins/observability/bridge.js";
import type { TurnContext } from "../../../src/v2/plugins/observability/types.js";

/** 收集指定投影事件的全部载荷。 */
function collect<K extends keyof ProjectionEvents>(
  bus: ProjectionBus,
  event: K,
): ProjectionEvents[K][] {
  const list: ProjectionEvents[K][] = [];
  bus.subscribe(event, (payload) => list.push(payload));
  return list;
}

describe("v2 observability bridge 翻译规则表", () => {
  it("segment:enter/leave → segmentEnter/segmentLeave，补 turnId 与固定墙钟戳", () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const turnContext: TurnContext = { currentTurnId: "turn-1" };
    const bridge = createBridge({ bus, turnContext, now: () => 42 });
    const enters = collect(bus, "segmentEnter");
    const leaves = collect(bus, "segmentLeave");

    bridge.onSegmentEnter({ meridian: "ren", slot: "mou" });
    bridge.onSegmentLeave({ meridian: "ren", slot: "mou" });

    expect(enters).toEqual([{ turnId: "turn-1", meridian: "ren", slot: "mou", ts: 42 }]);
    expect(leaves).toEqual([{ turnId: "turn-1", meridian: "ren", slot: "mou", ts: 42 }]);
  });

  it("无活动 turn 时段事件兜底 turnId=unknown，不抛错", () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const bridge = createBridge({ bus, turnContext: {}, now: () => 1 });
    const enters = collect(bus, "segmentEnter");

    bridge.onSegmentEnter({ meridian: "ren", slot: "cai" });

    expect(enters[0].turnId).toBe("unknown");
  });

  it("run:end → meridianRun：depth/durationMs/aborted 原样透传并补 turnId", () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const turnContext: TurnContext = { currentTurnId: "turn-7" };
    const bridge = createBridge({ bus, turnContext });
    const runs = collect(bus, "meridianRun");

    bridge.onRunEnd({ meridian: "du", depth: 1, durationMs: 128, aborted: false });
    bridge.onRunEnd({ meridian: "du", depth: 2, durationMs: 30, aborted: true });

    expect(runs).toEqual([
      { turnId: "turn-7", meridian: "du", depth: 1, durationMs: 128, aborted: false },
      { turnId: "turn-7", meridian: "du", depth: 2, durationMs: 30, aborted: true },
    ]);
  });

  it("kernel:error → error 级 logEntry（带 context 前缀），绝不转 turnError", () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const bridge = createBridge({ bus, turnContext: {}, now: () => 7 });
    const logs = collect(bus, "logEntry");
    // 规则表硬约束：内核错误与 turn 错误语义分层，订阅 turnError 验证永不发射。
    const turnErrorSpy = vi.fn();
    bus.subscribe("turnError", turnErrorSpy);

    bridge.onKernelError({ error: new Error("针里炸了"), context: "tool-meridian:permission" });

    expect(turnErrorSpy).not.toHaveBeenCalled();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual({
      level: "error",
      message: "[tool-meridian:permission] 针里炸了",
      context: {
        error: { name: "Error", message: "针里炸了" },
        source: "tool-meridian:permission",
      },
      ts: 7,
    });
  });

  it("kernel:error 无 context 时消息不加前缀；非 Error 值 String 化归一", () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const bridge = createBridge({ bus, turnContext: {} });
    const logs = collect(bus, "logEntry");

    bridge.onKernelError({ error: "字符串异常" });
    bridge.onKernelError({ error: { code: 500 } });

    expect(logs[0].message).toBe("字符串异常");
    expect(logs[0].context).toEqual({ error: { name: "Error", message: "字符串异常" } });
    expect(logs[1].context?.error).toEqual({ name: "Error", message: "[object Object]" });
  });
});

describe("v2 observability TopologyMirror 针镜像", () => {
  it("三元组键存取：add/kindOf/remove/clear 语义正确，同穴道不同插件互不覆盖", () => {
    const mirror = new TopologyMirror();

    mirror.add({ meridian: "ren", point: "before:mou", kind: "wrap", plugin: "plug-a" });
    mirror.add({ meridian: "ren", point: "before:mou", kind: "observe", plugin: "plug-b" });

    expect(mirror.kindOf("ren", "before:mou", "plug-a")).toBe("wrap");
    expect(mirror.kindOf("ren", "before:mou", "plug-b")).toBe("observe");
    expect(mirror.kindOf("ren", "before:mou", "plug-x")).toBeUndefined();

    mirror.remove({ meridian: "ren", point: "before:mou", plugin: "plug-a" });
    expect(mirror.kindOf("ren", "before:mou", "plug-a")).toBeUndefined();
    // 删一个属主不连累另一个。
    expect(mirror.kindOf("ren", "before:mou", "plug-b")).toBe("observe");

    mirror.clear();
    expect(mirror.kindOf("ren", "before:mou", "plug-b")).toBeUndefined();
  });
});
