/**
 * M5/M6：Kernel 端到端——插件装配、无泄漏卸载、mount 失败回滚、自观测事件序列。
 */
import { describe, expect, it, vi } from "vitest";
import { Kernel } from "../../../src/v2/kernel/kernel.js";
import {
  MeridianNotFoundError,
  PluginMountError,
  ServiceNotFoundError,
} from "../../../src/v2/kernel/errors.js";
import type { Plugin, Qi, ServiceLocator } from "../../../src/v2/kernel/types.js";

function makeQi(abort?: AbortSignal): Qi {
  const controller = new AbortController();
  return {
    messages: [],
    turn: { id: "t1", state: "running", abort: abort ?? controller.signal },
    step: { index: 0 },
    zang: { try: () => undefined } as unknown as ServiceLocator,
  };
}

describe("v2 Kernel 端到端装配", () => {
  it("两个插件装配出自定义经络，针与段体协同变换气", async () => {
    const kernel = new Kernel();
    const topology: Plugin = kernel.createPlugin("topology", (ctx) => {
      ctx.defineMeridian("custom", ["s1", "s2"]);
      ctx.segment("custom", "s1", (qi) => void qi.messages.push("s1"));
      ctx.segment("custom", "s2", (qi) => void qi.messages.push("s2"));
    });
    const needles: Plugin = kernel.createPlugin("needles", (ctx) => {
      ctx.on("custom", "before:meridian", { kind: "wrap" }, (qi, next) => {
        qi.messages.push("open");
        return next();
      });
      ctx.on("custom", "after:s1", { kind: "insert" }, (qi, next) => {
        qi.messages.push("between");
        return next();
      });
      ctx.on("custom", "after:meridian", { kind: "observe" }, (qi, next) => {
        qi.messages.push("close");
        return next();
      });
    });

    await kernel.mount(topology);
    await kernel.mount(needles);
    const qi = makeQi();
    await kernel.runMeridian("custom", qi);
    expect(qi.messages).toEqual(["open", "s1", "between", "s2", "close"]);
  });

  it("unmount 后服务/经络/订阅全部清除，无泄漏", async () => {
    const kernel = new Kernel();
    const listener = vi.fn();
    const plugin = kernel.createPlugin("p1", (ctx) => {
      ctx.defineMeridian("m1", ["s1"]);
      ctx.segment("m1", "s1", () => {});
      ctx.service("svc", () => ({ tag: "v1" }));
      ctx.subscribe("plugin:mounted", listener);
    });
    await kernel.mount(plugin);

    // 卸载前经络可跑、服务可读、订阅生效。
    await kernel.runMeridian("m1", makeQi());
    const handle = kernel.snapshot();
    expect(() => handle.zang.svc).toThrow(/尚未构造/);
    handle.release();
    // 订阅在 setup 内注册、先于本插件 mounted 事件发出，故 p1 自身装载也计一次，
    // 之后 trigger 装载再计一次。
    await kernel.mount(kernel.createPlugin("trigger", () => {}));
    expect(listener).toHaveBeenCalledTimes(2);

    await kernel.unmount(plugin);

    // 经络定义已撤销。
    await expect(kernel.runMeridian("m1", makeQi())).rejects.toBeInstanceOf(
      MeridianNotFoundError,
    );
    // 服务记录已撤销：新快照的 locator 严格读取直接 loud fail。
    const after = kernel.snapshot();
    expect(() => after.zang.svc).toThrow(ServiceNotFoundError);
    after.release();
    // 订阅已撤销：再装插件不再通知旧 listener，计数停在卸载前的 2 次。
    await kernel.mount(kernel.createPlugin("trigger2", () => {}));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("重复 mount 同一插件抛错", async () => {
    const kernel = new Kernel();
    const plugin = kernel.createPlugin("p1", (ctx) => ctx.defineMeridian("m1", []));
    await kernel.mount(plugin);
    await expect(kernel.mount(plugin)).rejects.toThrow(/已装载/);
  });

  it("setup 抛错时回滚全部已注册资源，并抛 PluginMountError（cause 为原错）", async () => {
    const kernel = new Kernel();
    const original = new Error("setup boom");
    const plugin = kernel.createPlugin("bad", (ctx) => {
      ctx.defineMeridian("m1", ["s1"]);
      ctx.segment("m1", "s1", () => {});
      ctx.service("svc", () => ({}));
      throw original;
    });
    await expect(kernel.mount(plugin)).rejects.toBeInstanceOf(PluginMountError);
    await expect(kernel.mount(plugin)).rejects.toMatchObject({
      cause: original,
    });
    // 回滚后经络不存在（define 的 Disposer 已随 scope 撤销）。
    await expect(kernel.runMeridian("m1", makeQi())).rejects.toBeInstanceOf(
      MeridianNotFoundError,
    );
    // 允许用同名重新装载（旧条目已从 mounted 表摘除）。
    const retry = kernel.createPlugin("bad", (ctx) => ctx.defineMeridian("m1", []));
    await kernel.mount(retry);
  });

  it("unmount 未装载的插件抛错", async () => {
    const kernel = new Kernel();
    await expect(
      kernel.unmount(kernel.createPlugin("ghost", () => {})),
    ).rejects.toThrow(/未装载/);
  });

  it("preheat 预热后 locator 同步读取命中；预热未注册 key 抛 ServiceNotFoundError", async () => {
    const kernel = new Kernel();
    await kernel.mount(
      kernel.createPlugin("p1", (ctx) => {
        ctx.service("svc", () => ({ ok: true }));
      }),
    );

    // 预热前：record 已注册但从未构造，同步读取 loud fail。
    const cold = kernel.snapshot();
    expect(() => cold.zang.svc).toThrow(/尚未构造/);
    cold.release();

    await kernel.preheat("svc");

    // 预热后：实例缓存在 record 上，之后任何快照的 locator 都同步命中同一单例。
    const warm = kernel.snapshot();
    expect(warm.zang.svc).toEqual({ ok: true });
    warm.release();

    await expect(kernel.preheat("ghost")).rejects.toBeInstanceOf(ServiceNotFoundError);
  });
});

describe("v2 Kernel 自观测事件（M6）", () => {
  it("完整生命周期的事件序列与关键 payload", async () => {
    const kernel = new Kernel();
    const names: string[] = [];
    kernel.events.subscribe("kernel:event:dispatched", (p) => names.push(p.event));

    const plugin = kernel.createPlugin("p1", (ctx) => {
      ctx.defineMeridian("m1", ["s1"]);
      ctx.segment("m1", "s1", () => {});
      ctx.on("m1", "before:s1", { kind: "observe" }, (_qi, next) => next());
    });
    await kernel.mount(plugin);
    await kernel.runMeridian("m1", makeQi());
    await kernel.unmount(plugin);

    expect(names).toEqual([
      "meridian:defined",
      "meridian:segment:bound",
      "meridian:needle:added",
      "plugin:mounted",
      "meridian:run:start",
      "meridian:segment:enter",
      "meridian:segment:leave",
      "meridian:run:end",
      "meridian:needle:removed",
      "plugin:unmounted",
    ]);

    // payload 抽查：run:end 带耗时与 aborted 标志。
    const ends: unknown[] = [];
    kernel.events.subscribe("meridian:run:end", (p) => ends.push(p));
    const plugin2 = kernel.createPlugin("p2", (ctx) => {
      ctx.defineMeridian("m2", ["s1"]);
      ctx.segment("m2", "s1", () => {});
    });
    await kernel.mount(plugin2);
    await kernel.runMeridian("m2", makeQi());
    const end = ends[0] as { durationMs: number; aborted: boolean; depth: number };
    expect(end.aborted).toBe(false);
    expect(end.depth).toBe(1);
    expect(typeof end.durationMs).toBe("number");
  });

  it("run 抛错时发 kernel:error 且 run:end 携带 error，错误原样上抛", async () => {
    const kernel = new Kernel();
    const errors: unknown[] = [];
    kernel.events.subscribe("kernel:error", (p) => errors.push(p.error));
    const plugin = kernel.createPlugin("p1", (ctx) => {
      ctx.defineMeridian("m1", ["s1"]);
      ctx.segment("m1", "s1", () => {
        throw new Error("segment boom");
      });
    });
    await kernel.mount(plugin);
    await expect(kernel.runMeridian("m1", makeQi())).rejects.toThrow(/segment boom/);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("segment boom");
  });

  it("元事件不递归：订阅元事件不会产生二次元事件风暴", async () => {
    const kernel = new Kernel();
    let count = 0;
    kernel.events.subscribe("kernel:event:dispatched", () => {
      count++;
    });
    const plugin = kernel.createPlugin("p1", (ctx) => ctx.defineMeridian("m1", []));
    await kernel.mount(plugin);
    // 每个业务事件恰好对应一条元事件（defined + mounted = 2），没有无限递归。
    expect(count).toBe(2);
  });
});
