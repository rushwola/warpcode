import { describe, expect, it, vi } from "vitest";
import { TypedEventEmitter } from "../src/runtime/typed-emitter.js";

// 定义一个用于测试的事件 map
interface TestEvents extends Record<string, unknown[]> {
  greet: [name: string];
  count: [n: number];
  data: [obj: { key: string }];
  noArg: [];
}

describe("TypedEventEmitter", () => {
  it("dispatches events to registered listeners", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener = vi.fn();
    emitter.on("greet", listener);

    emitter.emit("greet", "world");

    expect(listener).toHaveBeenCalledWith("world");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("supports multiple listeners for the same event", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener1 = vi.fn();
    const listener2 = vi.fn();

    emitter.on("count", listener1);
    emitter.on("count", listener2);
    emitter.emit("count", 42);

    expect(listener1).toHaveBeenCalledWith(42);
    expect(listener2).toHaveBeenCalledWith(42);
  });

  it("returns an unsubscribe function from on()", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener = vi.fn();
    const unsubscribe = emitter.on("greet", listener);

    emitter.emit("greet", "first");
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    emitter.emit("greet", "second");
    // 取消订阅后不再收到事件
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("once() fires listener only once and auto-unsubscribes", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener = vi.fn();
    emitter.once("greet", listener);

    emitter.emit("greet", "first");
    emitter.emit("greet", "second");

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith("first");
  });

  it("removeAllListeners clears all subscribers", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const greetListener = vi.fn();
    const countListener = vi.fn();
    emitter.on("greet", greetListener);
    emitter.on("count", countListener);

    emitter.removeAllListeners();

    emitter.emit("greet", "hi");
    emitter.emit("count", 1);

    expect(greetListener).not.toHaveBeenCalled();
    expect(countListener).not.toHaveBeenCalled();
  });

  it("listenerCount reflects current subscribers", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    expect(emitter.listenerCount("greet")).toBe(0);

    const unsub1 = emitter.on("greet", () => {});
    emitter.on("greet", () => {});
    expect(emitter.listenerCount("greet")).toBe(2);

    unsub1();
    expect(emitter.listenerCount("greet")).toBe(1);
  });

  it("passes multiple arguments correctly", () => {
    interface MultiArgEvents extends Record<string, unknown[]> {
      pair: [a: string, b: number];
    }
    const emitter = new TypedEventEmitter<MultiArgEvents>();
    const listener = vi.fn();
    emitter.on("pair", listener);

    emitter.emit("pair", "x", 99);

    expect(listener).toHaveBeenCalledWith("x", 99);
  });

  it("passes object payloads by reference", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const payload = { key: "value" };
    let received: { key: string } | null = null;
    emitter.on("data", (obj) => {
      received = obj;
    });

    emitter.emit("data", payload);

    expect(received).toBe(payload);
  });

  it("supports events with no arguments", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener = vi.fn();
    emitter.on("noArg", listener);

    emitter.emit("noArg");

    expect(listener).toHaveBeenCalledWith();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("emitting an event with no listeners does not throw", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    expect(() => emitter.emit("greet", "nobody listening")).not.toThrow();
  });
});
