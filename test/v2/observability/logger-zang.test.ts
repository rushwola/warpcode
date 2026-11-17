/**
 * logger 脏腑单测：级别门限、多 sink 扇出与"观测不伤 turn"的失败隔离。
 * sink 用手写内存替身，不碰文件系统与投影总线。
 */
import { describe, expect, it, vi } from "vitest";
import { createLoggerZang } from "../../../src/v2/plugins/observability/logger-zang.js";
import type { LogEntry, LogSink } from "../../../src/v2/plugins/observability/types.js";
import { construct } from "../support/kernel-harness.js";

/** 收集全部条目的内存 sink。 */
function collectingSink(): LogSink & { entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  return {
    entries,
    write(entry) {
      entries.push(entry);
    },
  };
}

describe("v2 observability logger-zang", () => {
  it("四档级别按门限过滤：info 门限下 debug 丢弃、info 及以上放行", () => {
    const sink = collectingSink();
    const logger = construct(createLoggerZang({ level: "info", sinks: [sink] }));

    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");

    expect(sink.entries.map((entry) => entry.level)).toEqual(["info", "warn", "error"]);
  });

  it("debug 门限下四档全放行，条目带墙钟戳与可选 context", () => {
    const sink = collectingSink();
    const fixedNow = () => 1700000000000;
    const logger = construct(
      createLoggerZang({ level: "debug", sinks: [sink], now: fixedNow }),
    );

    logger.debug("d", { requestId: "r1" });
    logger.info("i");

    expect(sink.entries).toEqual([
      { level: "debug", message: "d", ts: 1700000000000, context: { requestId: "r1" } },
      { level: "info", message: "i", ts: 1700000000000 },
    ]);
  });

  it("多 sink 扇出：同一条目逐家投递", () => {
    const a = collectingSink();
    const b = collectingSink();
    const logger = construct(createLoggerZang({ level: "info", sinks: [a, b] }));

    logger.info("一次构造，两处可见");

    expect(a.entries).toHaveLength(1);
    expect(b.entries).toHaveLength(1);
    expect(a.entries[0].message).toBe("一次构造，两处可见");
  });

  it("sink 抛错被脏腑兜底转 onError，不回抛且不影响后续 sink 与调用方", () => {
    const good = collectingSink();
    const bad: LogSink = {
      write() {
        throw new Error("磁盘满了");
      },
    };
    const onError = vi.fn();
    const logger = construct(
      createLoggerZang({ level: "info", sinks: [bad, good], onError }),
    );

    // 铁律：日志失败绝不能让调用方（段体/针）拿到异常。
    expect(() => logger.info("turn 继续")).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({ message: "磁盘满了" });
    // 坏 sink 之后的好 sink 仍收到条目。
    expect(good.entries.map((entry) => entry.message)).toEqual(["turn 继续"]);
  });

  it("dispose 时对带 flush 的 sink 排空缓冲", () => {
    const flush = vi.fn();
    const sink: LogSink = { write: () => {}, flush };
    const logger = construct(createLoggerZang({ level: "info", sinks: [sink] }));

    (logger as unknown as { dispose: () => void }).dispose();
    expect(flush).toHaveBeenCalledTimes(1);
  });
});
