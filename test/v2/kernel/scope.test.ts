/**
 * M1：EffectScope 行为测试。
 * 重点：逆序撤销、失败聚合 AggregateError 且不阻断后续、幂等、销毁后拒绝注册、
 * label 诊断、iterable 多笔注册。
 */
import { describe, expect, it, vi } from "vitest";
import { EffectScope } from "../../../src/v2/kernel/scope.js";

describe("v2 EffectScope", () => {
  it("严格按注册的逆序撤销", async () => {
    const scope = new EffectScope();
    const order: string[] = [];
    scope.add(() => void order.push("a"), "a");
    scope.add(() => void order.push("b"), "b");
    scope.add(() => void order.push("c"), "c");

    await scope.dispose();
    expect(order).toEqual(["c", "b", "a"]);
  });

  it("支持异步 disposer，按逆序 await", async () => {
    const scope = new EffectScope();
    const order: string[] = [];
    scope.add(
      () => new Promise<void>((resolve) => setTimeout(() => { order.push("slow"); resolve(); }, 10)),
      "slow",
    );
    scope.add(() => void order.push("fast"), "fast");

    await scope.dispose();
    expect(order).toEqual(["fast", "slow"]);
  });

  it("单个 disposer 抛错不阻断后续撤销，最终 AggregateError reject 且每笔错误走 onError", async () => {
    const onError = vi.fn();
    const scope = new EffectScope(onError);
    const order: string[] = [];
    scope.add(() => { throw new Error("e1"); }, "bad-1");
    scope.add(() => void order.push("ok"), "ok");
    scope.add(() => { throw new Error("e2"); }, "bad-2");

    await expect(scope.dispose()).rejects.toBeInstanceOf(AggregateError);
    // 逆序：bad-2 抛错 → ok 仍执行 → bad-1 抛错。
    expect(order).toEqual(["ok"]);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("重复 dispose 幂等：disposer 只执行一次，返回同一个 Promise", async () => {
    const scope = new EffectScope();
    const fn = vi.fn();
    scope.add(fn);

    const p1 = scope.dispose();
    const p2 = scope.dispose();
    expect(p1).toBe(p2);
    await p1;
    expect(fn).toHaveBeenCalledTimes(1);
    expect(scope.disposed).toBe(true);
  });

  it("销毁后 add 直接抛错", async () => {
    const scope = new EffectScope();
    await scope.dispose();
    expect(() => scope.add(() => {})).toThrow(/已销毁/);
  });

  it("effects() 返回带 label 的诊断列表", () => {
    const scope = new EffectScope();
    scope.add(() => {}, 'ctx.on("central")');
    scope.add(() => {});

    expect(scope.effects()).toEqual([
      { label: 'ctx.on("central")', settled: true },
      { label: undefined, settled: true },
    ]);
  });

  it("iterable 入参逐笔纳入追踪并按逆序撤销", async () => {
    const scope = new EffectScope();
    const order: string[] = [];
    const disposers = function* () {
      yield () => void order.push("x");
      yield () => void order.push("y");
    };
    scope.add(disposers(), "batch");

    await scope.dispose();
    expect(order).toEqual(["y", "x"]);
    expect(scope.effects()).toHaveLength(2);
  });
});
