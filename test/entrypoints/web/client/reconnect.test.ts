/**
 * 退避策略纯函数测试（node 环境）：随机源注入锁定确定性序列，
 * 定时器与 carrier 交互的测试在 store.test.ts 用假时钟覆盖。
 */
import { describe, expect, it } from "vitest";
import {
  backoffDelayMs,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
} from "../../../../src/entrypoints/web/client/src/lib/reconnect.js";

describe("v2 web client 重连退避", () => {
  it("random=0.5 时无抖动，序列严格翻倍并在 10s 封顶", () => {
    const fixed = (attempt: number): number => backoffDelayMs(attempt, () => 0.5);
    const sequence = [0, 1, 2, 3, 4, 5, 6, 7].map(fixed);
    expect(sequence).toEqual([250, 500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
  });

  it("抖动边界为 ±20%，封顶后仍按封顶值抖动", () => {
    expect(backoffDelayMs(0, () => 0)).toBe(RECONNECT_BASE_MS * 0.8);
    expect(backoffDelayMs(0, () => 1)).toBe(RECONNECT_BASE_MS * 1.2);
    expect(backoffDelayMs(99, () => 0)).toBe(RECONNECT_MAX_MS * 0.8);
    expect(backoffDelayMs(99, () => 1)).toBe(RECONNECT_MAX_MS * 1.2);
  });

  it("任何输入都不产生低于 50ms 的延迟（防忙等）", () => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      expect(backoffDelayMs(attempt, () => 0)).toBeGreaterThanOrEqual(50);
    }
  });
});
