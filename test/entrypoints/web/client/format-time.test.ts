/**
 * 消息时间格式化纯函数测试。
 * 全部用本地时区的 Date 构造固定时刻，now 显式注入，不依赖测试运行的真实时钟。
 */
import { describe, expect, it } from "vitest";
import { formatFullTime, formatMessageTime } from "../../../../src/entrypoints/web/client/src/lib/format-time.js";

/** 本地时区固定时刻构造，避免 UTC 字符串在不同时区机器上跑出不同日期。 */
function localTs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

describe("formatMessageTime：按日期跨度分级显示", () => {
  it("同一天只显示 HH:MM（含补零）", () => {
    const ts = localTs(2026, 11, 17, 9, 5);
    const now = localTs(2026, 11, 17, 18, 0);
    expect(formatMessageTime(ts, now)).toBe("09:05");
  });

  it("同一年但非今天：补月日 MM-DD HH:MM", () => {
    const ts = localTs(2026, 11, 15, 14, 32);
    const now = localTs(2026, 11, 17, 9, 0);
    expect(formatMessageTime(ts, now)).toBe("11-15 14:32");
  });

  it("跨年：补全年份 YYYY-MM-DD HH:MM", () => {
    const ts = localTs(2025, 12, 31, 23, 59);
    const now = localTs(2026, 1, 1, 0, 1);
    expect(formatMessageTime(ts, now)).toBe("2025-12-31 23:59");
  });

  it("跨月但同年不会误判成同一天", () => {
    const ts = localTs(2026, 10, 31, 8, 0);
    const now = localTs(2026, 11, 1, 8, 0);
    expect(formatMessageTime(ts, now)).toBe("10-31 08:00");
  });
});

describe("formatFullTime：悬停完整时间", () => {
  it("输出 YYYY-MM-DD HH:MM:SS，月日时分秒全部补零", () => {
    expect(formatFullTime(localTs(2026, 1, 2, 3, 4, 5))).toBe("2026-01-02 03:04:05");
  });
});
