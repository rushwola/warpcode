/**
 * M2：ServiceRegistry 行为测试。
 * 覆盖：懒构造/单例、inject 拓扑序、三色环检、缺失报错、严格/可选读取、
 * 属主约定、retain/release 延迟 dispose、依赖逆序退役、快照隔离。
 */
import { describe, expect, it, vi } from "vitest";
import { ServiceRegistry } from "../../../src/v2/kernel/service-registry.js";
import type { FlightRef, KernelLogger } from "../../../src/v2/kernel/types.js";
import {
  CycleDependencyError,
  ServiceNotFoundError,
} from "../../../src/v2/kernel/errors.js";

const silentLogger: KernelLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function makeRegistry() {
  const emit = vi.fn();
  const registry = new ServiceRegistry({ emit, logger: silentLogger });
  return { registry, emit };
}

const ref = (id: number): FlightRef => ({ id });

describe("v2 ServiceRegistry 懒构造与单例", () => {
  it("不 resolve 就不构造；多次 resolve 返回同一实例", async () => {
    const { registry } = makeRegistry();
    const factory = vi.fn(() => ({ tag: "svc" }));
    registry.register("svc", factory, undefined, "p1");

    expect(factory).not.toHaveBeenCalled();
    const snap = registry.capture();
    const first = await registry.resolveIn(snap, "svc");
    const second = await registry.resolveIn(snap, "svc");
    expect(factory).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
  });

  it("支持 async factory", async () => {
    const { registry } = makeRegistry();
    registry.register(
      "async",
      () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 5)),
      undefined,
      "p1",
    );
    const instance = await registry.resolveIn(registry.capture(), "async");
    expect(instance).toEqual({ ok: true });
  });

  it("并发 resolve 同一服务只构造一次", async () => {
    const { registry } = makeRegistry();
    const factory = vi.fn(
      () => new Promise((resolve) => setTimeout(() => resolve({}), 5)),
    );
    registry.register("svc", factory, undefined, "p1");
    const snap = registry.capture();
    const [a, b] = await Promise.all([
      registry.resolveIn(snap, "svc"),
      registry.resolveIn(snap, "svc"),
    ]);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("factory 抛错后允许后续重试", async () => {
    const { registry } = makeRegistry();
    let attempt = 0;
    registry.register(
      "flaky",
      () => {
        attempt++;
        if (attempt === 1) throw new Error("first fail");
        return { ok: true };
      },
      undefined,
      "p1",
    );
    const snap = registry.capture();
    await expect(registry.resolveIn(snap, "flaky")).rejects.toThrow(/first fail/);
    expect(await registry.resolveIn(snap, "flaky")).toEqual({ ok: true });
  });
});

describe("v2 ServiceRegistry 依赖图", () => {
  it("按 inject 拓扑序构造：依赖先于依赖者", async () => {
    const { registry } = makeRegistry();
    const order: string[] = [];
    registry.register("a", () => ({ order: order.push("a") }), undefined, "p1");
    registry.register(
      "b",
      ({ zang }) => {
        // 构造期同步读取依赖：inject 保证此刻 a 已是 active 实例。
        expect(zang.a).toBeDefined();
        return { order: order.push("b") };
      },
      { inject: ["a"] },
      "p1",
    );
    await registry.resolveIn(registry.capture(), "b");
    expect(order).toEqual(["a", "b"]);
  });

  it("循环依赖抛 CycleDependencyError 且消息含环路径", async () => {
    const { registry } = makeRegistry();
    registry.register("a", () => ({}), { inject: ["b"] }, "p1");
    registry.register("b", () => ({}), { inject: ["a"] }, "p1");
    await expect(registry.resolveIn(registry.capture(), "a")).rejects.toBeInstanceOf(
      CycleDependencyError,
    );
    await expect(registry.resolveIn(registry.capture(), "a")).rejects.toThrow(
      /a -> b -> a|b -> a -> b/,
    );
  });

  it("inject 了未注册的 key，首次构造时抛 ServiceNotFoundError", async () => {
    const { registry } = makeRegistry();
    registry.register("a", () => ({}), { inject: ["ghost"] }, "p1");
    await expect(registry.resolveIn(registry.capture(), "a")).rejects.toBeInstanceOf(
      ServiceNotFoundError,
    );
  });

  it("退役按依赖图逆序：EffectScope 式逆序卸载下被依赖者后 dispose", async () => {
    const { registry } = makeRegistry();
    const disposed: string[] = [];
    const offA = registry.register("a", () => ({}), {
      dispose: () => void disposed.push("a"),
    }, "p1");
    const offB = registry.register("b", () => ({}), {
      inject: ["a"],
      dispose: () => void disposed.push("b"),
    }, "p1");
    await registry.resolveIn(registry.capture(), "b");
    // 真实卸载路径：EffectScope 按注册逆序撤——b（后注册）先撤，a 后撤。
    await offB();
    await offA();
    expect(disposed).toEqual(["b", "a"]);
  });

  it("退役中的反向依赖：tombstone 里 inject 本服务的旧 record 先于本服务走完 dispose", async () => {
    const { registry } = makeRegistry();
    const order: string[] = [];
    const flight = ref(9);
    registry.register("a", () => ({}), {
      dispose: () => void order.push("a"),
    }, "p1");
    const offB = registry.register("b", () => ({}), {
      inject: ["a"],
      dispose: () => void order.push("b"),
    }, "p1");
    const snapB = registry.capture();
    registry.retain(snapB, flight);
    await registry.resolveIn(snapB, "b");

    // b 先退役：进入 tombstone 但被 flight 挂在 dependents 排空等待上。
    const bRetired = offB();
    await Promise.resolve();
    expect(order).toEqual([]);

    // flight 放行后 b 才走完 dispose。
    registry.release(snapB, flight);
    await bRetired;
    expect(order).toEqual(["b"]);
  });
});

describe("v2 ServiceRegistry 读取约定", () => {
  it("严格读取未注册 key 抛 ServiceNotFoundError；try() 返回 undefined", async () => {
    const { registry } = makeRegistry();
    const snap = registry.capture();
    await expect(registry.resolveIn(snap, "nope")).rejects.toBeInstanceOf(
      ServiceNotFoundError,
    );
    expect(registry.tryResolveIn(snap, "nope")).toBeUndefined();
  });

  it("locator 严格读已构造实例；未构造实例同步读取 loud fail", async () => {
    const { registry } = makeRegistry();
    registry.register("svc", () => ({ value: 1 }), undefined, "p1");
    const snap = registry.capture();
    const zang = registry.createLocator(snap);
    expect(() => zang.svc).toThrow(/尚未构造/);
    await registry.resolveIn(snap, "svc");
    expect(zang.svc).toEqual({ value: 1 });
    expect(zang.try("svc")).toEqual({ value: 1 });
    expect(zang.try("missing")).toBeUndefined();
    // symbol 通道暴露绑定快照，供 Kernel 识别 turn 句柄定位器。
    expect(registry.locatorSnapshot(zang)).toBe(snap);
  });
});

describe("v2 ServiceRegistry 属主与热替换", () => {
  it("同名异属主注册抛错", () => {
    const { registry } = makeRegistry();
    registry.register("svc", () => ({}), undefined, "p1");
    expect(() => registry.register("svc", () => ({}), undefined, "p2")).toThrow(
      /属主不同/,
    );
  });

  it("同属主替换：新快照见新实例，旧实例延迟到引用排空后 dispose", async () => {
    const { registry, emit } = makeRegistry();
    const disposeOld = vi.fn();
    registry.register("svc", () => ({ version: 1 }), { dispose: disposeOld }, "p1");

    const snap1 = registry.capture();
    const flight = ref(1);
    registry.retain(snap1, flight);
    await registry.resolveIn(snap1, "svc");

    // 替换发生在 flight 在飞期间。
    registry.register("svc", () => ({ version: 2 }), undefined, "p1");
    await Promise.resolve();
    expect(disposeOld).not.toHaveBeenCalled();

    const snap2 = registry.capture();
    expect(await registry.resolveIn(snap2, "svc")).toEqual({ version: 2 });
    // 旧快照仍解析到旧实例（装配快照不可变）。
    expect(await registry.resolveIn(snap1, "svc")).toEqual({ version: 1 });

    // flight 释放前旧实例不能 dispose；释放后唤醒。
    registry.release(snap1, flight);
    await vi.waitFor(() => expect(disposeOld).toHaveBeenCalledTimes(1));
    expect(emit).toHaveBeenCalledWith("service:disposed", { key: "svc" });
  });

  it("无在飞引用时替换立即退役旧实例", async () => {
    const { registry } = makeRegistry();
    const disposeOld = vi.fn();
    registry.register("svc", () => ({ version: 1 }), { dispose: disposeOld }, "p1");
    await registry.resolveIn(registry.capture(), "svc");
    registry.register("svc", () => ({ version: 2 }), undefined, "p1");
    await vi.waitFor(() => expect(disposeOld).toHaveBeenCalledTimes(1));
  });

  it("未构造过的服务退役时不调用 dispose 钩子", async () => {
    const { registry } = makeRegistry();
    const dispose = vi.fn();
    const off = registry.register("svc", () => ({}), { dispose }, "p1");
    await off();
    expect(dispose).not.toHaveBeenCalled();
  });
});
