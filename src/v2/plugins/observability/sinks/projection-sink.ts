/**
 * projection-sink：把日志条目转成 logEntry 投影事件，供 web 日志面板与事件 tail 消费。
 *
 * 两道流量整形，防止日志风暴撑爆 WS：
 * 1. 级别门限（缺省 info）：debug 条目在 info 门限下整档丢弃；
 * 2. debug 节流：1 秒窗口最多透传 20 条 debug，超出的只计数不发帧，窗口滚动时
 *    合并成一条"…N 条 debug 已合并"，既压住帧量又不丢失"有大量 debug"这个事实。
 * 非 debug 级别不节流——warn/error 是低频且必须可见的信号。
 */
import type { LogLevel, ProjectionBus } from "../../../contract/events.js";
import type { LogEntry, LogSink } from "../types.js";

/** debug 节流窗口长度（毫秒）。 */
export const DEBUG_WINDOW_MS = 1000;
/** 每个窗口透传 debug 条目的上限。 */
export const DEBUG_WINDOW_LIMIT = 20;
/** 合并提示文案模板（N 运行期填入）。 */
const MERGED_MESSAGE = (count: number): string => `…${count} 条 debug 已合并`;

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface ProjectionSinkOptions {
  bus: ProjectionBus;
  /** 门限级别；低于该级别的条目直接丢弃。 */
  level: LogLevel;
  /** 时钟注入（测试用 fake timer），缺省 Date.now。 */
  now?: () => number;
}

export function createProjectionSink(options: ProjectionSinkOptions): LogSink {
  const now = options.now ?? Date.now;
  const threshold = LEVEL_RANK[options.level];

  /** 当前窗口起点（0 表示尚未见过 debug 条目）。 */
  let windowStart = 0;
  /** 当前窗口已透传 + 已计数的 debug 总数。 */
  let windowCount = 0;
  /** 当前窗口被节流合并的条数。 */
  let mergedCount = 0;
  /** 合并帧采用的时间戳：取最后一条被合并条目的 ts，保证时间线不错位。 */
  let mergedTs = 0;

  function emit(entry: LogEntry): void {
    options.bus.emit("logEntry", entry);
  }

  /** 窗口滚动前把上一窗口的合并计数补发一条；无积压则 no-op。 */
  function flushMerged(): void {
    if (mergedCount <= 0) return;
    emit({ level: "debug", message: MERGED_MESSAGE(mergedCount), ts: mergedTs });
    mergedCount = 0;
  }

  return {
    write(entry) {
      // 门限：sink 自带一道（logger 脏腑也有一道），使本 sink 可独立单测与复用。
      if (LEVEL_RANK[entry.level] < threshold) return;

      if (entry.level !== "debug") {
        // warn/error/info 直通，不参与窗口记账。
        emit(entry);
        return;
      }

      const ts = now();
      if (windowStart === 0 || ts - windowStart >= DEBUG_WINDOW_MS) {
        // 新窗口：先补发上一窗口的合并行，再重置记账。
        flushMerged();
        windowStart = ts;
        windowCount = 0;
      }
      windowCount += 1;
      if (windowCount <= DEBUG_WINDOW_LIMIT) {
        emit(entry);
      } else {
        mergedCount += 1;
        mergedTs = entry.ts;
      }
    },

    // 插件卸载时排空：最后一个窗口若有积压，补一条合并帧再退订，不留暗账。
    flush() {
      flushMerged();
    },
  };
}
