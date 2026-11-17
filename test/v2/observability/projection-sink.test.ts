/**
 * projection-sink 单测：级别门限与 debug 节流（1 秒窗口 20 条，超出合并）。
 * sink 的窗口判定纯靠注入时钟的 ts 差值、内部没有定时器，故用可变 now 驱动，
 * 不依赖 vi fake timer 的初始墙钟。
 */
import { describe, expect, it } from "vitest";
import { TypedEventBus } from "../../../src/v2/kernel/index.js";
import type { ProjectionEvents } from "../../../src/v2/contract/events.js";
import {
  DEBUG_WINDOW_LIMIT,
  DEBUG_WINDOW_MS,
  createProjectionSink,
} from "../../../src/v2/plugins/observability/sinks/projection-sink.js";
import type { LogEntry } from "../../../src/v2/plugins/observability/types.js";

/** 收集投影总线上的 logEntry 帧。 */
function collectLogEntries(bus: TypedEventBus<ProjectionEvents>): LogEntry[] {
  const entries: LogEntry[] = [];
  bus.subscribe("logEntry", (payload) => entries.push(payload));
  return entries;
}

function entry(level: LogEntry["level"], ts: number, message = "m"): LogEntry {
  return { level, message, ts };
}

describe("v2 observability projection-sink", () => {
  it("info 门限：debug 整档丢弃，info/warn/error 直通且不参与节流", () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const sink = createProjectionSink({ bus, level: "info" });
    const entries = collectLogEntries(bus);

    sink.write(entry("debug", 10));
    sink.write(entry("info", 10));
    sink.write(entry("warn", 10));
    sink.write(entry("error", 10));

    expect(entries.map((e) => e.level)).toEqual(["info", "warn", "error"]);
  });

  it("debug 门限：窗口内前 20 条透传，第 21 条起只计数不发帧", () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const sink = createProjectionSink({ bus, level: "debug", now: () => 1000 });
    const entries = collectLogEntries(bus);

    for (let i = 0; i < DEBUG_WINDOW_LIMIT + 15; i++) {
      sink.write(entry("debug", 100, `d-${i}`));
    }

    expect(entries).toHaveLength(DEBUG_WINDOW_LIMIT);
    expect(entries[entries.length - 1].message).toBe(`d-${DEBUG_WINDOW_LIMIT - 1}`);
  });

  it("窗口滚动后补发一条合并帧，新窗口重新放行 20 条", () => {
    let clock = 1000;
    const bus = new TypedEventBus<ProjectionEvents>();
    const sink = createProjectionSink({ bus, level: "debug", now: () => clock });
    const entries = collectLogEntries(bus);

    // 第一窗口（clock=1000）：20 透传 + 5 被合并。
    for (let i = 0; i < DEBUG_WINDOW_LIMIT + 5; i++) {
      sink.write(entry("debug", 100, `d-${i}`));
    }
    expect(entries).toHaveLength(DEBUG_WINDOW_LIMIT);

    // 跨过 1 秒窗口后的第一条 debug：先补发合并帧，再作为新窗口首条透传。
    clock = 1000 + DEBUG_WINDOW_MS + 1;
    sink.write(entry("debug", clock, "new-window"));

    expect(entries).toHaveLength(DEBUG_WINDOW_LIMIT + 2);
    expect(entries[DEBUG_WINDOW_LIMIT]).toEqual({
      level: "debug",
      message: "…5 条 debug 已合并",
      ts: 100, // 合并帧 ts 取最后一条被合并条目的 ts，而非窗口时钟
    });
    expect(entries[DEBUG_WINDOW_LIMIT + 1].message).toBe("new-window");
  });

  it("flush 立即排空积压的合并计数，无积压时 no-op", () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const sink = createProjectionSink({ bus, level: "debug", now: () => 1000 });
    const entries = collectLogEntries(bus);

    sink.flush?.();
    expect(entries).toHaveLength(0);

    for (let i = 0; i < DEBUG_WINDOW_LIMIT + 3; i++) {
      sink.write(entry("debug", 100));
    }
    sink.flush?.();

    expect(entries[entries.length - 1]).toEqual({
      level: "debug",
      message: "…3 条 debug 已合并",
      ts: 100,
    });
  });

  it("高频 info/warn/error 不被节流：窗口外逐条直通", () => {
    let clock = 1000;
    const bus = new TypedEventBus<ProjectionEvents>();
    const sink = createProjectionSink({ bus, level: "debug", now: () => clock });
    const entries = collectLogEntries(bus);

    // 先把 debug 窗口占满，确认非 debug 帧不受窗口记账影响。
    for (let i = 0; i < DEBUG_WINDOW_LIMIT + 50; i++) {
      sink.write(entry("debug", 100));
    }
    for (let i = 0; i < 30; i++) {
      sink.write(entry("warn", clock, `w-${i}`));
    }

    expect(entries.filter((e) => e.level === "warn")).toHaveLength(30);
    expect(entries.filter((e) => e.level === "debug")).toHaveLength(DEBUG_WINDOW_LIMIT);
  });
});
