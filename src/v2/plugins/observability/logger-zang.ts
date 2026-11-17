/**
 * logger 脏腑：运行日志的流外扇出点（β2）。
 *
 * 职责刻意做小：按级别门限构造 LogEntry，再逐个交给 sink。sink 是可插拔的
 *（file-sink 落盘、projection-sink 上总线），脏腑不关心条目最终去哪。
 * 铁律是"观测不能影响 turn"：sink 抛错在脏腑层再兜一道 try/catch 转 onError
 *（sink 实现内部也自兜，双保险），日志方法本身永远不抛。
 *
 * 与内核 KernelLogger 的分工（spec §5.2）：内核在插件之下、看不到脏腑，
 * 它的启动期诊断继续走 stderr 的 consoleLogger；本脏腑服务段体/插件的
 * 业务运行日志，两条设施并存、互不替换。
 */
import type { ServiceFactory } from "../../kernel/index.js";
import type { LogLevel } from "../../contract/events.js";
import type { LogEntry, LogSink, LoggerZang } from "./types.js";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LoggerZangDeps {
  /** 门限级别；低于该级别的日志在构造条目前即丢弃。 */
  level: LogLevel;
  /** 已构造好的 sink 列表（脏腑不负责 sink 的生命周期创建）。 */
  sinks: LogSink[];
  /** 时钟注入（测试用 fake timer），缺省 Date.now。 */
  now?: () => number;
  /** sink 兜底异常收口（生产接 kernel:error）。 */
  onError?: (error: unknown) => void;
}

export function createLoggerZang(deps: LoggerZangDeps): ServiceFactory<LoggerZang> {
  const threshold = LEVEL_RANK[deps.level];
  const now = deps.now ?? Date.now;

  return () => {
    const log = (
      level: LogLevel,
      message: string,
      context?: Record<string, unknown>,
    ): void => {
      // 门限挡在最前：debug 风暴下连条目对象都不构造。
      if (LEVEL_RANK[level] < threshold) return;
      const entry: LogEntry = {
        level,
        message,
        ts: now(),
        // context 缺省时不带键，保证落盘/投影的形状最小。
        ...(context !== undefined ? { context } : {}),
      };
      for (const sink of deps.sinks) {
        try {
          sink.write(entry);
        } catch (error) {
          // 双保险：sink 理应自兜，这里防止任何漏网异常逃出脏腑打断 turn。
          deps.onError?.(error);
        }
      }
    };

    return {
      debug: (message, context) => log("debug", message, context),
      info: (message, context) => log("info", message, context),
      warn: (message, context) => log("warn", message, context),
      error: (message, context) => log("error", message, context),
      // 生命周期钩子不进窄接口（同 sessions 范式），注册处经 dispose 选项调用。
      dispose() {
        for (const sink of deps.sinks) sink.flush?.();
      },
    };
  };
}
