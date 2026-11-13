/**
 * M3：MeridianRegistry + compose 洋葱引擎测试（深度/abort 在 hot-swap.test.ts）。
 */
import { describe, expect, it, vi } from "vitest";
import {
  MeridianRegistry,
  compose,
} from "../../../src/v2/kernel/meridian.js";
import type { Qi } from "../../../src/v2/kernel/types.js";
import type { KernelLogger } from "../../../src/v2/kernel/types.js";
import {
  AcupointNotFoundError,
  MeridianNotFoundError,
} from "../../../src/v2/kernel/errors.js";

const silentLogger: KernelLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function makeRegistry() {
  const emit = vi.fn();
  return { registry: new MeridianRegistry({ emit, logger: silentLogger }), emit };
}

function makeQi(abort?: AbortSignal): Qi {
  const controller = new AbortController();
  return {
    messages: [],
    turn: { id: "t1", state: "running", abort: abort ?? controller.signal },
    step: { index: 0 },
    // 本文件的经络测试不读脏腑，给一个最小 locator 即可。
    zang: { try: () => undefined } as unknown as Qi["zang"],
  };
}

const noopHooks = { onEnter: () => {}, onLeave: () => {} };

describe("v2 MeridianRegistry 拓扑与穴道", () => {
  it("重复声明同名经络抛错；引用不存在的经络报 MeridianNotFoundError 并附合法名清单", () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["a"], "p1");
    expect(() => registry.define("m1", ["b"], "p1")).toThrow(/已存在/);
    expect(() => registry.capture("ghost")).toThrow(MeridianNotFoundError);
    expect(() => registry.capture("ghost")).toThrow(/m1/);
  });

  it("非法穴道报 AcupointNotFoundError 且消息列出全部合法穴道", () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["a"], "p1");
    expect(() => registry.on("m1", "before:nope", "observe", () => {}, "p1")).toThrow(
      AcupointNotFoundError,
    );
    expect(() => registry.on("m1", "before:nope", "observe", () => {}, "p1")).toThrow(
      /before:meridian.*before:a.*after:a.*after:meridian/,
    );
  });

  it("绑定不存在的槽位抛错并附合法槽位清单", () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["a"], "p1");
    expect(() => registry.segment("m1", "nope", () => {}, "p1")).toThrow(/合法槽位/);
  });
});

describe("v2 compose 洋葱派发", () => {
  it("完整洋葱序：before 针下行 → 段体 → after 针上行，经络针包在最外层", async () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["s1"], "p1");
    const trace: string[] = [];
    registry.on("m1", "before:meridian", "observe", async (_q, next) => {
      trace.push("meridian-before-down");
      await next();
      trace.push("meridian-before-up");
    }, "p1");
    registry.on("m1", "before:s1", "wrap", async (_q, next) => {
      trace.push("slot-before-down");
      await next();
      trace.push("slot-before-up");
    }, "p1");
    registry.segment("m1", "s1", () => void trace.push("segment"), "p1");
    registry.on("m1", "after:s1", "observe", async (_q, next) => {
      trace.push("slot-after-down");
      await next();
      trace.push("slot-after-up");
    }, "p1");

    const snap = registry.capture("m1");
    await compose("m1", snap.steps, noopHooks)(makeQi());
    expect(trace).toEqual([
      "meridian-before-down",
      "slot-before-down",
      "segment",
      "slot-after-down",
      "slot-after-up",
      "slot-before-up",
      "meridian-before-up",
    ]);
  });

  it("四种 kind：wrap/insert 改气可见；short-circuit 跳过下游且写入的结果折回可见", async () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["s1", "s2"], "p1");
    registry.on("m1", "before:s1", "wrap", (qi, next) => {
      qi.messages.push("wrapped");
      return next();
    }, "p1");
    registry.on("m1", "before:s1", "insert", (qi, next) => {
      qi.messages.push("inserted");
      return next();
    }, "p1");
    // 在 s1 前短路：s1 段体与整个 s2 都不执行。
    registry.on("m1", "after:s1", "short-circuit", (qi) => {
      qi.messages.push("rejected-result");
      // 故意不调 next()。
    }, "p1");
    const seg1 = vi.fn((qi: Qi) => void qi.messages.push("seg1"));
    const seg2 = vi.fn();
    registry.segment("m1", "s1", seg1, "p1");
    registry.segment("m1", "s2", seg2, "p1");

    const qi = makeQi();
    await compose("m1", registry.capture("m1").steps, noopHooks)(qi);
    expect(qi.messages).toEqual([
      "wrapped",
      "inserted",
      "seg1",
      "rejected-result",
    ]);
    expect(seg2).not.toHaveBeenCalled();
  });

  it("after 针在段刚结束即可观察段产物", async () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["s1"], "p1");
    registry.segment("m1", "s1", (qi) => void qi.messages.push("done"), "p1");
    let seen: unknown;
    registry.on("m1", "after:s1", "observe", (qi, next) => {
      seen = qi.messages[0];
      return next();
    }, "p1");
    await compose("m1", registry.capture("m1").steps, noopHooks)(makeQi());
    expect(seen).toBe("done");
  });

  it("同一针内 next() 调用两次抛错，段体只执行一次", async () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["s1"], "p1");
    const segment = vi.fn();
    registry.segment("m1", "s1", segment, "p1");
    registry.on("m1", "before:s1", "wrap", async (_qi, next) => {
      await next();
      await next(); // 第二次必须抛错。
    }, "p1");
    await expect(
      compose("m1", registry.capture("m1").steps, noopHooks)(makeQi()),
    ).rejects.toThrow(/next\(\) called multiple times/);
    expect(segment).toHaveBeenCalledTimes(1);
  });

  it("针 Disposer 撤针后不再执行", async () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["s1"], "p1");
    const needle = vi.fn((_qi: Qi, next: () => Promise<void>) => next());
    const off = registry.on("m1", "before:s1", "observe", needle, "p1");
    off();
    await compose("m1", registry.capture("m1").steps, noopHooks)(makeQi());
    expect(needle).not.toHaveBeenCalled();
  });

  it("未绑定段体的槽位：针照常按序执行，链上无段步骤", async () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["s1"], "p1");
    const order: string[] = [];
    registry.on("m1", "before:s1", "observe", (_q, next) => {
      order.push("before");
      return next();
    }, "p1");
    registry.on("m1", "after:s1", "observe", (_q, next) => {
      order.push("after");
      return next();
    }, "p1");
    const snap = registry.capture("m1");
    expect(snap.steps.every((step) => step.type === "needle")).toBe(true);
    await compose("m1", snap.steps, noopHooks)(makeQi());
    expect(order).toEqual(["before", "after"]);
  });
});

describe("v2 段体替换与快照不可变", () => {
  it("replaceSegment 后新段生效、针栈保留；Disposer 还原旧段体", async () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["s1"], "p1");
    registry.segment("m1", "s1", (qi) => void qi.messages.push("v1"), "p1");
    const needle = vi.fn((_qi: Qi, next: () => Promise<void>) => next());
    registry.on("m1", "before:s1", "observe", needle, "p1");

    const restore = registry.replaceSegment(
      "m1",
      "s1",
      (qi) => void qi.messages.push("v2"),
      "p2",
    );
    const qi = makeQi();
    await compose("m1", registry.capture("m1").steps, noopHooks)(qi);
    expect(qi.messages).toEqual(["v2"]);
    expect(needle).toHaveBeenCalledTimes(1); // 针栈不受替换影响。

    restore();
    const qi2 = makeQi();
    await compose("m1", registry.capture("m1").steps, noopHooks)(qi2);
    expect(qi2.messages).toEqual(["v1"]);
  });

  it("capture 产出的快照不受后续替换影响（在飞链安全）", async () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["s1"], "p1");
    registry.segment("m1", "s1", (qi) => void qi.messages.push("old"), "p1");
    const frozen = registry.capture("m1");
    registry.replaceSegment("m1", "s1", (qi) => void qi.messages.push("new"), "p1");

    const qi = makeQi();
    await compose("m1", frozen.steps, noopHooks)(qi);
    expect(qi.messages).toEqual(["old"]);
  });

  it("段体进入/离开回调按槽位触发", async () => {
    const { registry } = makeRegistry();
    registry.define("m1", ["s1", "s2"], "p1");
    registry.segment("m1", "s1", () => {}, "p1");
    registry.segment("m1", "s2", () => {}, "p1");
    const enters: string[] = [];
    const leaves: string[] = [];
    await compose("m1", registry.capture("m1").steps, {
      onEnter: (slot) => enters.push(slot),
      onLeave: (slot) => leaves.push(slot),
    })(makeQi());
    expect(enters).toEqual(["s1", "s2"]);
    expect(leaves).toEqual(["s1", "s2"]);
  });
});
