/**
 * timing：计时聚合器（β2）。
 *
 * 设计选择（spec §5.4）：不挂 wrap 针、不重复计时——内核派发引擎已经在唯一
 * chokepoint 发射 segment:enter/leave 与带 durationMs 的 run:end，本模块只做
 * 流外 subscribe 聚合，没人看观测视图时开销只剩总线分发，符合"观测不能影响 turn"。
 *
 * 数据分两侧喂入（订阅在插件 index/debug 工厂里接线，本类保持纯逻辑可单测）：
 * - 内核侧：段进出配对、根中脉 run:end 收口；
 * - 投影侧：toolCallStarted/Finished 配工具耗时、usage 折叠 token。
 * 发射时机：depth===1 的根中脉 run:end（kernel finally 内、turnComplete 之前，
 * 调用栈保证先后，不依赖两个订阅者的投递次序）。多 step turn 每个 step 的根
 * run:end 发一版**累计**时间线，同 turnId 覆盖留存，最后一版即完整时间线。
 */
import type {
  ProjectionBus,
  TimelineSegment,
  TimelineToolRun,
} from "../../contract/events.js";
import type { LlmUsage } from "../../../llm/provider.js";
import type { TimelineRecord, TurnContext } from "./types.js";

/** 留存的最近 turn 数上限：流外状态也要有界，防止超长会话内存单调增长。 */
const MAX_TURNS = 10;
/** 计时交叉校验的容差（毫秒）；段和与 run:end durationMs 只可能差调度误差。 */
export const TIMING_TOLERANCE_MS = 20;

/** 尚未配对 leave 的在飞段记录。 */
interface OpenSegment {
  meridian: string;
  slot: string;
  startTs: number;
}

/** 尚未收口的在飞工具记录。 */
interface OpenTool {
  name: string;
  startTs: number;
}

/** 单个 turn 的聚合中间态。 */
interface TurnTiming extends TimelineRecord {
  /** 段进出栈：经络嵌套时 LIFO 配对。 */
  open: OpenSegment[];
  /** toolCallId → 在飞工具；收口后转进 toolRuns。 */
  tools: Map<string, OpenTool>;
}

export interface TimingCoordinator {
  /** 内核 meridian:segment:enter。 */
  onSegmentEnter(payload: { meridian: string; slot: string }): void;
  /** 内核 meridian:segment:leave。 */
  onSegmentLeave(payload: { meridian: string; slot: string }): void;
  /** 内核 meridian:run:end；depth===1 时发一版累计 turnTimeline。 */
  onRunEnd(payload: {
    meridian: string;
    depth: number;
    durationMs: number;
    aborted: boolean;
  }): void;
  /** 投影 toolCallStarted。 */
  onToolStarted(payload: { toolCallId: string; name: string }): void;
  /** 投影 toolCallFinished。 */
  onToolFinished(payload: {
    toolCallId: string;
    name: string;
    isError: boolean;
  }): void;
  /** 投影 usage：同 turn 多次模型请求逐档累加。 */
  onUsage(usage: LlmUsage): void;
  /** 读某 turn 的留存记录（未出现过返回 undefined）。 */
  getTimeline(turnId: string): TimelineRecord | undefined;
  /** 按 turn 顺序读全部留存（最近 MAX_TURNS 个）。 */
  listTimelines(): TimelineRecord[];
  /** 测试/卸载用：清空全部中间态。 */
  dispose(): void;
}

export interface TimingDeps {
  bus: ProjectionBus;
  turnContext: TurnContext;
  now?: () => number;
}

export function createTimingCoordinator(deps: TimingDeps): TimingCoordinator {
  const now = deps.now ?? Date.now;
  /** turnId → 聚合态；Map 插入序即 turn 开始序。 */
  const turns = new Map<string, TurnTiming>();

  /** 取当前 turn 的聚合态；无活动 turn 时返回 undefined（防御性，正常路径不会发生）。 */
  function current(): TurnTiming | undefined {
    const id = deps.turnContext.currentTurnId;
    return id ? turns.get(id) : undefined;
  }

  /** 建新 turn 桶并执行有界淘汰：超过 MAX_TURNS 时删最老的一个。 */
  function ensureTurn(turnId: string): TurnTiming {
    let timing = turns.get(turnId);
    if (!timing) {
      timing = {
        turnId,
        segments: [],
        toolRuns: [],
        open: [],
        tools: new Map(),
      };
      turns.set(turnId, timing);
      if (turns.size > MAX_TURNS) {
        const oldest = turns.keys().next().value;
        if (oldest !== undefined) turns.delete(oldest);
      }
    }
    return timing;
  }

  return {
    onSegmentEnter({ meridian, slot }) {
      const id = deps.turnContext.currentTurnId;
      if (!id) return; // 无活动 turn 的机制事件不记账（启动期诊断等）。
      ensureTurn(id).open.push({ meridian, slot, startTs: now() });
    },

    onSegmentLeave({ meridian, slot }) {
      const timing = current();
      if (!timing) return;
      // LIFO 找最近一个同名进栈帧：嵌套经络下栈顶可能属于内层经络，
      // 故逆序匹配 meridian+slot，而不是直接 pop 栈顶。
      let matchIndex = -1;
      for (let i = timing.open.length - 1; i >= 0; i--) {
        const frame = timing.open[i];
        if (frame.meridian === meridian && frame.slot === slot) {
          matchIndex = i;
          break;
        }
      }
      if (matchIndex < 0) return; // 配对失败只丢弃：内核保证成对，这是纯防御分支。
      const [frame] = timing.open.splice(matchIndex, 1);
      const segment: TimelineSegment = {
        meridian,
        slot,
        durationMs: Math.max(0, now() - frame.startTs),
      };
      timing.segments.push(segment);
    },

    onRunEnd({ depth }) {
      const timing = current();
      if (!timing) return;
      // 只在根中脉（depth 1）收口：工具脉等嵌套 run:end 的耗时已含在父段内，
      // 不单独成帧。多 step turn 每个 step 的根 run:end 都发一版累计快照。
      if (depth !== 1) return;
      deps.bus.emit("turnTimeline", {
        turnId: timing.turnId,
        segments: [...timing.segments],
        toolRuns: [...timing.toolRuns],
        ...(timing.usage ? { usage: timing.usage } : {}),
      });
    },

    onToolStarted({ toolCallId, name }) {
      const timing = current();
      if (!timing) return;
      timing.tools.set(toolCallId, { name, startTs: now() });
    },

    onToolFinished({ toolCallId, name, isError }) {
      const timing = current();
      if (!timing) return;
      const open = timing.tools.get(toolCallId);
      const startTs = open?.startTs ?? now();
      const toolRun: TimelineToolRun = {
        // 以 finished 帧的 name 为准（started 缺失时仍能成条，不丢观测）。
        name,
        durationMs: Math.max(0, now() - startTs),
        isError,
      };
      timing.toolRuns.push(toolRun);
      timing.tools.delete(toolCallId);
    },

    onUsage(usage) {
      const timing = current();
      if (!timing) return;
      // 多 step turn 每轮模型请求都有 usage：逐档累加，时间线给整 turn 的总成本。
      const prev = timing.usage;
      timing.usage = prev
        ? {
            inputTokens: prev.inputTokens + usage.inputTokens,
            outputTokens: prev.outputTokens + usage.outputTokens,
            totalTokens: prev.totalTokens + usage.totalTokens,
          }
        : { ...usage };
    },

    getTimeline(turnId) {
      return turns.get(turnId);
    },

    listTimelines() {
      return [...turns.values()].map((timing) => ({
        turnId: timing.turnId,
        segments: [...timing.segments],
        toolRuns: [...timing.toolRuns],
        ...(timing.usage ? { usage: timing.usage } : {}),
      }));
    },

    dispose() {
      turns.clear();
    },
  };
}
