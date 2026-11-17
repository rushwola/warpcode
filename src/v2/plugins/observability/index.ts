/**
 * observability 内置插件：β2 观测三件套（spec §5）。
 *
 * 一个插件而非三个：logger/debug 两脏腑与 bridge/timing 流外订阅共享同一个
 * turnId 上下文与内核订阅句柄，拆开只会制造插件间隐式时序。整体可卸载——
 * 卸掉后人体照常跑 turn，只是没有日志文件/观测 query/时间线，这本身就是
 * "观测是流外能力"的结构证明。
 *
 * 两类订阅的生命周期分挂（零内核改动解法）：
 * - 内核总线（KernelEvents）：经 ctx.subscribe，Disposer 由插件 EffectScope 自动托管；
 * - 投影总线（ProjectionEvents）：PluginContext 没有它的订阅面，故在 debug/logger
 *   脏腑工厂内自行 subscribe，Disposer 存实例、经 ServiceOptions.dispose 退订
 *（loader 已把 projection 注册为脏腑，工厂 inject 即可解析）。
 */
import type { Kernel, Plugin } from "../../kernel/index.js";
import type { LogLevel, ProjectionBus } from "../../contract/events.js";
import type { ConfigZang } from "../core-zang/config.js";
import { createBridge, TopologyMirror } from "./bridge.js";
import { createDebugZang } from "./debug-zang.js";
import { createLoggerZang } from "./logger-zang.js";
import { createFileSink } from "./sinks/file-sink.js";
import { createProjectionSink } from "./sinks/projection-sink.js";
import { createTimingCoordinator } from "./timing.js";
import {
  DEFAULT_OBSERVABILITY_CONFIG,
  type LogSink,
  type ObservabilityConfig,
  type TurnContext,
} from "./types.js";

const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

/**
 * 合并三层观测配置：内置默认 < warpcode.jsonc 的 observability namespace <
 * 编程式 options.config（测试/嵌入方显式覆盖）。
 *
 * 坏值静默回退默认而不是 loud fail：观测的立身纪律是"永不拖累 turn"，配置笔误
 * （ringSize 写成负数、level 拼错）降级到默认值即可，没必要让组合根启动失败。
 * 配置在脏腑构造期读一次——懒构造单例不热更，改配置后 reload 本插件才生效。
 */
function resolveConfig(
  config: ConfigZang | undefined,
  override: ObservabilityConfig | undefined,
  now: () => number,
): { logLevel: LogLevel; ringSize: number; fileLogging: boolean; now: () => number } {
  const ns = config?.getAll("observability") ?? {};
  const logLevel =
    typeof ns.logLevel === "string" && (LOG_LEVELS as string[]).includes(ns.logLevel)
      ? (ns.logLevel as LogLevel)
      : DEFAULT_OBSERVABILITY_CONFIG.logLevel;
  const ringSize =
    typeof ns.ringSize === "number" && Number.isInteger(ns.ringSize) && ns.ringSize > 0
      ? ns.ringSize
      : DEFAULT_OBSERVABILITY_CONFIG.ringSize;
  const fileLogging =
    typeof ns.fileLogging === "boolean"
      ? ns.fileLogging
      : DEFAULT_OBSERVABILITY_CONFIG.fileLogging;
  // 显式覆盖只摊平已知三键，undefined 不遮蔽文件配置。
  return {
    logLevel: override?.logLevel ?? logLevel,
    ringSize: override?.ringSize ?? ringSize,
    fileLogging: override?.fileLogging ?? fileLogging,
    now,
  };
}

export interface ObservabilityPluginOptions {
  /** 内核句柄：订阅机制事件、listMounted 拓扑重建。 */
  kernel: Kernel;
  /** 投影总线：发射观测事件 + 订阅全量投影帧入环。 */
  projection: ProjectionBus;
  /** 工作区根：文件日志定位在其 .warpcode/logs 下。 */
  root: string;
  /** 可选配置（M1b 起由 config 脏腑 observability namespace 下传）。 */
  config?: ObservabilityConfig;
  /** 时钟注入（测试用 fake timer），缺省 Date.now。 */
  now?: () => number;
}

/** 调用具体实现自带的内部 dispose 钩子（窄接口不暴露它，同 core-zang 范式）。 */
function disposeInternal(instance: unknown): void {
  (instance as { dispose?: () => void }).dispose?.();
}

export function createObservabilityPlugin(
  options: ObservabilityPluginOptions,
): Plugin {
  const now = options.now ?? Date.now;

  return {
    name: "observability",
    setup(ctx) {
      const { kernel, projection, root } = options;

      // 跨内核侧/投影侧共享的纯闭包状态：自身不持订阅句柄，无清理负担。
      const turnContext: TurnContext = {};
      const topology = new TopologyMirror();
      const timing = createTimingCoordinator({ bus: projection, turnContext, now });
      const bridge = createBridge({ bus: projection, turnContext, now });

      // —— 内核机制事件侧：ctx.subscribe 由 EffectScope 自动托管退订 ——
      // 段进出同时喂 bridge（投影翻译）与 timing（栈配对计时）。
      ctx.subscribe("meridian:segment:enter", (payload) => {
        bridge.onSegmentEnter(payload);
        timing.onSegmentEnter(payload);
      });
      ctx.subscribe("meridian:segment:leave", (payload) => {
        bridge.onSegmentLeave(payload);
        timing.onSegmentLeave(payload);
      });
      ctx.subscribe("meridian:run:end", (payload) => {
        bridge.onRunEnd(payload);
        timing.onRunEnd(payload);
      });
      // 内核错误只转 logEntry，不转 turnError（规则表 §4.2）。
      ctx.subscribe("kernel:error", (payload) => {
        bridge.onKernelError(payload);
      });
      // 针事件是唯一带 kind + 属主的拓扑信号，养在镜像里供 assembly query 补 kind。
      ctx.subscribe("meridian:needle:added", (payload) => {
        topology.add(payload);
      });
      ctx.subscribe("meridian:needle:removed", (payload) => {
        topology.remove(payload);
      });

      // —— logger 脏腑：工厂内按当前配置建双 sink（投影 + 文件），文件 sink 可由配置关闭 ——
      // 工厂闭包而非 setup 直建：配置要经 config 脏腑读，而它只在服务构造期随 locator 可达。
      ctx.service(
        "logger",
        (c) => {
          const resolved = resolveConfig(
            c.zang.config as ConfigZang,
            options.config,
            now,
          );
          const sinks: LogSink[] = [
            createProjectionSink({ bus: projection, level: resolved.logLevel, now }),
          ];
          if (resolved.fileLogging) {
            sinks.push(
              createFileSink({
                root,
                // 写盘异常转内核错误事件：bridge 会把它翻成 error 级 logEntry，
                // 形成"文件日志失败但 turn 照常、投影日志可见"的闭环。
                onError: (error) =>
                  kernel.events.emit("kernel:error", {
                    error,
                    context: "observability:file-sink",
                  }),
              }),
            );
          }
          return createLoggerZang({
            level: resolved.logLevel,
            sinks,
            now,
            onError: (error) =>
              kernel.events.emit("kernel:error", {
                error,
                context: "observability:logger",
              }),
          })(c);
        },
        // projection-sink 持有投影总线；config 提供 observability namespace。
        { inject: ["projection", "config"], dispose: disposeInternal },
      );

      // —— debug 脏腑：环/镜像/query；投影订阅在工厂内、dispose 退订 ——
      ctx.service(
        "debug",
        (c) => {
          const resolved = resolveConfig(c.zang.config as ConfigZang, options.config, now);
          return createDebugZang({
            kernel,
            ringSize: resolved.ringSize,
            turnContext,
            topology,
            timing,
            now,
          })(c);
        },
        // messages query 要读 sessions；projection 是环写入与重放的总线；config 定环容量。
        { inject: ["projection", "sessions", "config"], dispose: disposeInternal },
      );
    },
  };
}
