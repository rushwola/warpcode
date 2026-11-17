/**
 * debug 脏腑：观控只读查询面 + 投影事件环形缓冲（β2）。
 *
 * 持四块状态（spec §5.3）：
 * 1. 环形缓冲：每条投影事件进环打单调 seq（从 1 起），容量默认 512，
 *    seq 是 HTTP/WS 断线重连协议的基石；
 * 2. 装配拓扑：不做纯事件镜像（meridian:defined 不带属主、卸载无移除事件），
 *    而是 query 时以 kernel.listMounted() 的 EffectSnapshot.label 按插件重建，
 *    针的 kind 由 TopologyMirror 的事件镜像补齐；
 * 3. turn 状态镜像：订阅 turn 生命周期投影，维护 currentTurnId/state/lastError；
 * 4. 最近时间线：timing 聚合器是唯一真相源，这里只转引用，不复制状态。
 *
 * 生命周期要点：投影总线不是 PluginContext 的订阅面，本脏腑在工厂内自行
 * subscribe，Disposer 存实例、经 ServiceOptions.dispose 退订（loader 已把
 * projection 注册为脏腑，工厂 inject 它即可拿到）。重放期间用布尔标志让
 * 本脏腑的全部投影订阅静默——TypedEventBus.emit 全同步，普通布尔足以防重入，
 * 同时避免重放帧二次污染 timing/状态镜像。
 */
import { PROJECTION_EVENT_NAMES } from "../../contract/events.js";
import type {
  ProjectionBus,
  ProjectionEvents,
} from "../../contract/events.js";
import type {
  Disposer,
  Kernel,
  ServiceFactory,
  TurnState,
} from "../../kernel/index.js";
import type { SessionsZang } from "../core-zang/sessions.js";
import { TopologyMirror } from "./bridge.js";
import type { TimingCoordinator } from "./timing.js";
import type {
  AssemblySnapshot,
  DebugQueryKind,
  DebugQuerySuccess,
  MeridianTopology,
  PluginTopology,
  ReplayResult,
  RingEvent,
  TimelineRecord,
  TurnContext,
  TurnStateMirror,
} from "./types.js";

/** debug 脏腑对外窄接口；runtime dispatch 只经这些方法读状态。 */
export interface DebugZang {
  /** 四种只读查询；turnId 仅 messages 有意义，缺省取当前 turn。 */
  query(kind: DebugQueryKind, turnId?: string): DebugQuerySuccess;
  /** 环切片查询（只查不投）：两载体共用的回放接缝。 */
  replay(afterSeq: number): ReplayResult;
  /** 环容量（配置 ringSize 的只读投影）：WS _hello 控制帧要带给客户端。 */
  ringCapacity(): number;
  /** in-process 回放：把环切片在投影总线上重放一遍；gap 时原样回 gap 结果。 */
  replayToBus(bus: ProjectionBus, afterSeq: number): ReplayResult;
  /** 退订全部投影总线订阅。 */
  dispose(): void;
}

export interface DebugZangDeps {
  kernel: Kernel;
  ringSize: number;
  turnContext: TurnContext;
  topology: TopologyMirror;
  timing: TimingCoordinator;
  now?: () => number;
}

/**
 * 定容环形缓冲：Map 之外的最小自实现。seq 单调不归零（reload 后新脏腑从 1
 * 重来的场景由 hub 的 _gap 机制兜底，见 spec §6.4），淘汰只丢最老帧。
 */
class RingBuffer {
  private items: RingEvent[] = [];
  private seq = 0;

  constructor(private readonly capacity: number) {
    if (capacity <= 0) throw new Error("环形缓冲容量必须为正数");
  }

  record(event: string, payload: unknown): RingEvent {
    this.seq += 1;
    const frame: RingEvent = { seq: this.seq, event, payload };
    this.items.push(frame);
    if (this.items.length > this.capacity) this.items.shift();
    return frame;
  }

  replay(afterSeq: number): ReplayResult {
    // afterSeq<=0 视为"要全部留存"：整环回放，不判 gap（首连语义）。
    if (afterSeq <= 0) return { gap: false, events: [...this.items] };
    if (this.items.length === 0) return { gap: false, events: [] };
    const oldestSeq = this.items[0].seq;
    if (afterSeq < oldestSeq) {
      // 客户端要的第一帧已被淘汰：无法增量补洞，调用方改走快照重建。
      return { gap: true, oldestSeq };
    }
    return {
      gap: false,
      events: this.items.filter((frame) => frame.seq > afterSeq),
    };
  }

  /** 容量只读访问：_hello 帧的 ringSize 字段与配置测试共用。 */
  getCapacity(): number {
    return this.capacity;
  }
}

/**
 * 解析 EffectSnapshot.label（格式由 kernel.createContext 单点产生，单测钉死防漂移）：
 * service(key) / defineMeridian(name) / segment(m.s) / replaceSegment(m.s) /
 * on(m.point) / subscribe(event)。
 */
function parseLabel(label: string | undefined): { kind: string; inner: string } | undefined {
  if (!label) return undefined;
  const match = /^([a-zA-Z]+)\((.*)\)$/.exec(label);
  // 未识别 label 不报错：资源计数仍在 resourceCount 里体现，前向兼容内核新注册动词。
  if (!match) return { kind: "other", inner: label };
  return { kind: match[1], inner: match[2] };
}

/** 按第一个点切分（穴道名含冒号如 before:mou，不能整体 split）。 */
function splitFirstDot(inner: string): [string, string] {
  const index = inner.indexOf(".");
  return index < 0 ? [inner, ""] : [inner.slice(0, index), inner.slice(index + 1)];
}

/** query 时从 listMounted 快照重建装配拓扑（混合方案的"query 时 reconcile"半步）。 */
function buildAssembly(
  kernel: Kernel,
  topology: TopologyMirror,
  now: number,
): AssemblySnapshot {
  const mounted = kernel.listMounted();

  const plugins: PluginTopology[] = mounted.map((info) => {
    const services: string[] = [];
    const meridians: string[] = [];
    const segments: PluginTopology["segments"] = [];
    const needles: PluginTopology["needles"] = [];
    const subscriptions: string[] = [];

    for (const effect of info.effects) {
      const parsed = parseLabel(effect.label);
      if (!parsed) continue;
      switch (parsed.kind) {
        case "service":
          services.push(parsed.inner);
          break;
        case "defineMeridian":
          meridians.push(parsed.inner);
          break;
        case "segment":
        case "replaceSegment": {
          const [meridian, slot] = splitFirstDot(parsed.inner);
          segments.push({ meridian, slot, replaced: parsed.kind === "replaceSegment" });
          break;
        }
        case "on": {
          const [meridian, point] = splitFirstDot(parsed.inner);
          needles.push({ meridian, point });
          break;
        }
        case "subscribe":
          subscriptions.push(parsed.inner);
          break;
        default:
          // other/未知 label：保留在 effects 原始快照里，不强行归类。
          break;
      }
    }

    return {
      name: info.name,
      resourceCount: info.effects.length,
      services,
      meridians,
      segments,
      needles,
      subscriptions,
      effects: info.effects.map((effect) => ({
        label: effect.label,
        settled: effect.settled,
      })),
    };
  });

  // 经络视图：属主取 defineMeridian 的插件；槽位合并各插件 segment 标签
  //（base 声明六槽、tool-meridian replaceSegment 接管 xing 都要可见）；
  // 针的 kind 查事件镜像，查不到给 unknown 而不是臆测。
  const ownerByMeridian = new Map<string, string>();
  const slotsByMeridian = new Map<string, string[]>();
  const needlesByMeridian = new Map<
    string,
    MeridianTopology["needles"]
  >();

  for (const plugin of plugins) {
    for (const name of plugin.meridians) {
      if (!ownerByMeridian.has(name)) ownerByMeridian.set(name, plugin.name);
    }
    for (const segment of plugin.segments) {
      const list = slotsByMeridian.get(segment.meridian) ?? [];
      if (!list.includes(segment.slot)) list.push(segment.slot);
      slotsByMeridian.set(segment.meridian, list);
    }
    for (const needle of plugin.needles) {
      const list = needlesByMeridian.get(needle.meridian) ?? [];
      list.push({
        point: needle.point,
        kind: topology.kindOf(needle.meridian, needle.point, plugin.name) ?? "unknown",
        plugin: plugin.name,
      });
      needlesByMeridian.set(needle.meridian, list);
    }
  }

  const meridians: MeridianTopology[] = [...ownerByMeridian.entries()].map(([name, owner]) => ({
    name,
    ownerPlugin: owner,
    slots: slotsByMeridian.get(name) ?? [],
    needles: needlesByMeridian.get(name) ?? [],
  }));

  return { generatedAt: now, plugins, meridians };
}

export function createDebugZang(deps: DebugZangDeps): ServiceFactory<DebugZang> {
  return (c) => {
    // inject 保证两者已构造；locator 同步读命中实例。
    const bus = c.zang.projection as ProjectionBus;
    const sessions = c.zang.sessions as SessionsZang;
    const now = deps.now ?? Date.now;
    const ring = new RingBuffer(deps.ringSize);
    const turnContext: TurnContext = deps.turnContext;

    /** turn 状态镜像（spec §5.3 第三块）。 */
    const mirror: TurnStateMirror = { state: "idle" };
    /** 重放重入标志：true 时本脏腑的一切投影订阅静默，见文件头注。 */
    let replaying = false;
    const disposers: Disposer[] = [];

    /** 包一层重放守卫的订阅；返回的 Disposer 统一收集到实例。 */
    function guardedSubscribe<K extends keyof ProjectionEvents>(
      event: K,
      handler: (payload: ProjectionEvents[K]) => void,
    ): void {
      disposers.push(
        bus.subscribe(event, (payload) => {
          if (replaying) return;
          handler(payload);
        }),
      );
    }

    // —— 环形写入：全量投影事件逐个订阅（名单常量是唯一事实源，新增事件自动入环），
    //    seq 在本脏腑单点分配 ——
    for (const name of PROJECTION_EVENT_NAMES) {
      disposers.push(
        bus.subscribe(name, (payload) => {
          if (replaying) return;
          ring.record(name, payload);
        }),
      );
    }

    // —— turn 上下文与状态镜像 ——
    guardedSubscribe("turnStarted", (payload) => {
      turnContext.currentTurnId = payload.turnId;
      mirror.currentTurnId = payload.turnId;
      mirror.state = "running";
      mirror.lastError = undefined;
    });
    guardedSubscribe("statusChanged", (payload) => {
      mirror.state = payload.state as TurnState;
    });
    guardedSubscribe("turnComplete", () => {
      mirror.state = "done";
    });
    guardedSubscribe("turnAborted", () => {
      mirror.state = "aborting";
    });
    guardedSubscribe("turnError", (payload) => {
      mirror.state = "error";
      // 契约保证 payload.error 在发射点已归一化为 {name,message}，拷贝一份即可，
      // 不能再走 String() 兜底——那会把普通对象退化成 "[object Object]"。
      mirror.lastError = { ...payload.error };
    });

    // —— timing 的投影侧喂数（内核侧订阅在插件 setup 用 ctx.subscribe）——
    guardedSubscribe("toolCallStarted", (payload) => {
      deps.timing.onToolStarted({
        toolCallId: payload.toolCallId,
        name: payload.name,
      });
    });
    guardedSubscribe("toolCallFinished", (payload) => {
      deps.timing.onToolFinished({
        toolCallId: payload.toolCallId,
        name: payload.name,
        isError: payload.isError,
      });
    });
    guardedSubscribe("usage", (payload) => {
      deps.timing.onUsage(payload.usage);
    });

    const zang: DebugZang = {
      query(kind, turnId) {
        switch (kind) {
          case "assembly":
            return {
              available: true,
              query: "assembly",
              assembly: buildAssembly(deps.kernel, deps.topology, now()),
            };
          case "turnState":
            // 拷贝一份：调用方 mutate 不到内部镜像。
            return {
              available: true,
              query: "turnState",
              turn: {
                state: mirror.state,
                ...(mirror.currentTurnId !== undefined
                  ? { currentTurnId: mirror.currentTurnId }
                  : {}),
                ...(mirror.lastError ? { lastError: { ...mirror.lastError } } : {}),
              },
            };
          case "timeline": {
            const timelines: TimelineRecord[] = deps.timing.listTimelines();
            return { available: true, query: "timeline", timelines };
          }
          case "messages": {
            // 显式 turnId 优先；缺省取当前 turn；都没有时给 null 空信封。
            const target = turnId ?? turnContext.currentTurnId ?? null;
            return {
              available: true,
              query: "messages",
              turnId: target,
              messages: target ? sessions.getMessages(target) : [],
            };
          }
          default: {
            // 联合穷尽守卫：HTTP 层有白名单，走到这里说明出现了未接线的新 query。
            const exhaustive: never = kind;
            throw new Error(`未知 debugQuery 类型：${String(exhaustive)}`);
          }
        }
      },

      replay(afterSeq) {
        return ring.replay(afterSeq);
      },

      ringCapacity() {
        return ring.getCapacity();
      },

      replayToBus(targetBus, afterSeq) {
        const result = ring.replay(afterSeq);
        if (result.gap) return result;
        // emit 全同步：标志在同一调用栈内生效并复位，重放帧不会二次进环/记账。
        replaying = true;
        try {
          for (const frame of result.events) {
            targetBus.emit(
              frame.event as keyof ProjectionEvents,
              frame.payload as ProjectionEvents[keyof ProjectionEvents],
            );
          }
        } finally {
          replaying = false;
        }
        return result;
      },

      dispose() {
        for (const dispose of disposers) dispose();
        disposers.length = 0;
      },
    };

    return zang;
  };
}
