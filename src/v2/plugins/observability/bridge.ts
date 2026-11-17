/**
 * bridge：内核机制事件 → 投影事件的唯一翻译点（spec §4.2 规则表）。
 *
 * 纪律：全仓不允许在别处私自转译这两类事件。规则一次定死：
 * - meridian:segment:enter/leave → segmentEnter/segmentLeave（补 turnId、ts）；
 * - meridian:run:end → meridianRun（透传 depth/durationMs/aborted，补 turnId）；
 * - kernel:error → logEntry(level=error)，**不**转 turnError——内核内部错误不一定
 *   使 turn 失败，两个错误语义分层；
 * - plugin:* 不重复投影（loader 已有 pluginLoaded 一族）；
 * - service:* / meridian:defined / needle:* 不直接投影（高频机制事件，进 debug
 *   拓扑镜像经 debugQuery 拉取，不吵事件通道）；
 * - kernel:event:dispatched 不投影（元事件，投影它会无限递归）。
 *
 * bridge 自身异常由 TypedEventBus 的订阅者隔离兜底转 kernel:error，不回抛发射方；
 * 而 kernel:error 又回流到本桥的 onKernelError——它只写投影总线，不会二次触发
 * 内核总线，无递归。
 */
import type {
  KernelEvents,
  NeedleKind,
} from "../../kernel/index.js";
import type { ProjectionBus } from "../../contract/events.js";
import type { TurnContext } from "./types.js";

export interface BridgeDeps {
  bus: ProjectionBus;
  turnContext: TurnContext;
  /** 时钟注入（测试可固定），缺省 Date.now。 */
  now?: () => number;
}

export interface Bridge {
  onSegmentEnter(payload: KernelEvents["meridian:segment:enter"]): void;
  onSegmentLeave(payload: KernelEvents["meridian:segment:leave"]): void;
  onRunEnd(payload: KernelEvents["meridian:run:end"]): void;
  onKernelError(payload: KernelEvents["kernel:error"]): void;
}

/** 把任意错误归一化成 JSON 安全形状：Error 取 name/message，其余 String 化。 */
function normalizeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: "Error", message: String(error) };
}

export function createBridge(deps: BridgeDeps): Bridge {
  const now = deps.now ?? Date.now;
  /** 无活动 turn 时的兜底 turnId；正常路径段事件都发生在 turn 内，仅防御性使用。 */
  const UNKNOWN_TURN = "unknown";

  return {
    onSegmentEnter({ meridian, slot }) {
      deps.bus.emit("segmentEnter", {
        turnId: deps.turnContext.currentTurnId ?? UNKNOWN_TURN,
        meridian,
        slot,
        ts: now(),
      });
    },

    onSegmentLeave({ meridian, slot }) {
      deps.bus.emit("segmentLeave", {
        turnId: deps.turnContext.currentTurnId ?? UNKNOWN_TURN,
        meridian,
        slot,
        ts: now(),
      });
    },

    onRunEnd({ meridian, depth, durationMs, aborted }) {
      deps.bus.emit("meridianRun", {
        turnId: deps.turnContext.currentTurnId ?? UNKNOWN_TURN,
        meridian,
        depth,
        durationMs,
        aborted,
      });
    },

    onKernelError({ error, context }) {
      const normalized = normalizeError(error);
      deps.bus.emit("logEntry", {
        level: "error",
        // 消息里带 context 前缀，开发者在日志面板能直接定位是哪个机制件报的错。
        message: context ? `[${context}] ${normalized.message}` : normalized.message,
        context: { error: normalized, ...(context ? { source: context } : {}) },
        ts: now(),
      });
    },
  };
}

/**
 * 针镜像：needle:added/removed 事件是唯一带 kind + 属主的拓扑信号，
 * 供 debug 脏腑 query 时给 label 重建出的穴道补 kind。独立成类、纯内存可单测。
 */
export class TopologyMirror {
  /** 键格式 `${meridian}|${point}|${plugin}` → kind。 */
  private readonly needles = new Map<string, NeedleKind>();

  private static key(meridian: string, point: string, plugin: string): string {
    return `${meridian}|${point}|${plugin}`;
  }

  add(payload: {
    meridian: string;
    point: string;
    kind: NeedleKind;
    plugin: string;
  }): void {
    this.needles.set(
      TopologyMirror.key(payload.meridian, payload.point, payload.plugin),
      payload.kind,
    );
  }

  remove(payload: { meridian: string; point: string; plugin: string }): void {
    this.needles.delete(TopologyMirror.key(payload.meridian, payload.point, payload.plugin));
  }

  kindOf(meridian: string, point: string, plugin: string): NeedleKind | undefined {
    return this.needles.get(TopologyMirror.key(meridian, point, plugin));
  }

  clear(): void {
    this.needles.clear();
  }
}
