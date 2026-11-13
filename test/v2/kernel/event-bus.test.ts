/**
 * M1：TypedEventBus 行为测试。
 * 重点钉死三条铁律：订阅者异常隔离、元事件 chokepoint 不递归、退订幂等。
 */
import { describe, expect, it, vi } from "vitest";
import { TypedEventBus, META_EVENT, ERROR_EVENT } from "../../../src/v2/kernel/event-bus.js";
import type { KernelEvents } from "../../../src/v2/kernel/types.js";

function makeBus() {
  return new TypedEventBus<KernelEvents>();
}

describe("v2 TypedEventBus", () => {
  it("多个订阅者都收到事件，退订后不再收到", () => {
    const bus = makeBus();
    const a = vi.fn();
    const b = vi.fn();
    const offA = bus.subscribe("plugin:mounted", a);
    bus.subscribe("plugin:mounted", b);

    bus.emit("plugin:mounted", { name: "p1" });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledWith({ name: "p1" });

    offA();
    offA(); // 重复退订不报错（幂等）
    bus.emit("plugin:mounted", { name: "p2" });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it("订阅者同步抛错不影响发射方和其他订阅者，错误转 kernel:error", () => {
    const bus = makeBus();
    const errors: unknown[] = [];
    bus.subscribe(ERROR_EVENT, (p) => errors.push(p.error));
    const boom = vi.fn(() => {
      throw new Error("boom");
    });
    const after = vi.fn();

    bus.subscribe("plugin:unmounted", boom);
    bus.subscribe("plugin:unmounted", after);

    // 发射方不抛错（异常被总线隔离）。
    expect(() => bus.emit("plugin:unmounted", { name: "p" })).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect((errors[0] as Error).message).toBe("boom");
  });

  it("订阅者返回 rejected promise 不影响发射方，拒绝原因转 kernel:error", async () => {
    const bus = makeBus();
    const errors: unknown[] = [];
    bus.subscribe(ERROR_EVENT, (p) => errors.push(p.error));

    bus.subscribe("plugin:mounted", () => Promise.reject(new Error("async boom")));
    expect(() => bus.emit("plugin:mounted", { name: "p" })).not.toThrow();

    // 等微任务排空，rejected promise 的 catch 回调才有机会执行。
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("async boom");
  });

  it("每次公开派发都经 chokepoint 发一条元事件，且元事件不递归触发自身", () => {
    const bus = makeBus();
    const metaEvents: KernelEvents["kernel:event:dispatched"][] = [];
    bus.subscribe(META_EVENT, (p) => metaEvents.push(p));

    bus.emit("plugin:mounted", { name: "p" });
    bus.emit("service:registered", { key: "llm", plugin: "p" });

    // 两次公开派发 = 两条元事件；派发元事件本身不再产生新的元事件（无无限递归）。
    expect(metaEvents).toEqual([
      { event: "plugin:mounted", payload: { name: "p" } },
      { event: "service:registered", payload: { key: "llm", plugin: "p" } },
    ]);
  });

  it("kernel:error 的订阅者自身再抛错时降级 console.error，不递归不炸发射方", () => {
    const bus = makeBus();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    bus.subscribe(ERROR_EVENT, () => {
      throw new Error("error channel broken");
    });
    bus.subscribe("plugin:mounted", () => {
      throw new Error("origin");
    });

    expect(() => bus.emit("plugin:mounted", { name: "p" })).not.toThrow();
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it("无订阅者时 emit 不抛错", () => {
    const bus = makeBus();
    expect(() => bus.emit("plugin:mounted", { name: "p" })).not.toThrow();
  });
});
