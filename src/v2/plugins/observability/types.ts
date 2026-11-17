/**
 * observability 插件的共享形状（β2 观测三件套）。
 *
 * 分层：本文件只放类型，不放运行时逻辑。日志条目、环形帧、拓扑快照、query 回程
 * 都是要跨总线/跨载体（in-process 与 HTTP/WS）流动的数据，全部约束为 JSON 安全形状：
 * 时间戳 number、Error 在发射点归一化为 {name,message}，不出现 Date/Map/类实例。
 */
import type { LlmMessage, LlmUsage } from "../../../llm/provider.js";
import type { LogLevel, TimelineSegment, TimelineToolRun } from "../../contract/events.js";
import type { NeedleKind, TurnState } from "../../kernel/index.js";

/** 一条运行日志：logger 脏腑内部、file sink 落盘、logEntry 投影三处共用同一形状。 */
export interface LogEntry {
  level: LogLevel;
  message: string;
  /** 结构化上下文（可选）；只允许 JSON 安全形状，WS 序列化不丢语义。 */
  context?: Record<string, unknown>;
  /** 墙钟戳（毫秒）；时钟经工厂注入，测试可换 fake timer。 */
  ts: number;
}

/**
 * 日志 sink 极小接口：只写不问。
 * 写盘失败等异常在实现内部 try/catch 收口，绝不让 sink 失败反噬 turn
 *（jingluo §11.2：观测在流外，不能影响 turn）。
 */
export interface LogSink {
  write(entry: LogEntry): void;
  /** 可选：插件卸载时排空缓冲（典型：projection-sink 合并中的 debug 行）。 */
  flush?(): void;
}

/** logger 脏腑对外窄接口；段体经 qi.zang.logger.info(...) 使用。 */
export interface LoggerZang {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}

/** observability 配置（M1b 接 config 脏腑的 observability namespace）。 */
export interface ObservabilityConfig {
  logLevel?: LogLevel;
  ringSize?: number;
  fileLogging?: boolean;
}

/** 缺省配置：info 门限、512 环、文件日志开。 */
export const DEFAULT_OBSERVABILITY_CONFIG = {
  logLevel: "info",
  ringSize: 512,
  fileLogging: true,
} as const satisfies Required<ObservabilityConfig>;

/**
 * turn 上下文：bridge 翻译机制事件时补 turnId 的唯一来源。
 * 由 debug 脏腑订阅投影 turnStarted 维护，bridge/timing 只读——一个纯闭包对象，
 * 自身不持任何订阅句柄，故生命周期不受 EffectScope 约束。
 */
export interface TurnContext {
  currentTurnId?: string;
}

/** 环形缓冲里的一帧投影事件；seq 由 debug 脏腑单点分配（重连协议的基石）。 */
export interface RingEvent {
  seq: number;
  event: string;
  payload: unknown;
}

/**
 * 环切片查询结果。
 * gap=true 表示客户端要的起点已滚出环形缓冲，调用方必须改走快照重建
 *（WS 发 _gap 控制帧；in-process 经 debugResult 的 replayGap 信封，两载体共用本接缝）。
 */
export type ReplayResult =
  | { gap: true; oldestSeq: number }
  | { gap: false; events: RingEvent[] };

/** 针在拓扑镜像里的键：经络 + 穴道 + 属主插件三元组唯一确定一根针。 */
export type NeedleMirrorKey = string;

/** 针拓扑条目的形状（kind 缺失时给 "unknown"，不臆测意图）。 */
export type TopologyNeedleKind = NeedleKind | "unknown";

/** 单个插件的资源归属快照（query 时从 listMounted() 的 label 字符串重建）。 */
export interface PluginTopology {
  name: string;
  /** 该插件 EffectScope 当前托管的资源总数（含未归类 label）。 */
  resourceCount: number;
  /** service(key) 注册的脏腑名。 */
  services: string[];
  /** defineMeridian(name) 声明的经络名。 */
  meridians: string[];
  /** segment/replaceSegment 绑定；replaced=true 表示接管的是前任段体。 */
  segments: Array<{ meridian: string; slot: string; replaced: boolean }>;
  /** on(meridian.point) 扎针穴道；kind 查事件维护的针镜像。 */
  needles: Array<{ meridian: string; point: string }>;
  /** subscribe(event) 的内核事件订阅。 */
  subscriptions: string[];
  /** 原始诊断快照（settled 标志保留，UI 可展示资源是否已回填 disposer）。 */
  effects: Array<{ label?: string; settled: boolean }>;
}

/** 一条经络的拓扑视图：属主、槽位、当前针栈。 */
export interface MeridianTopology {
  name: string;
  ownerPlugin: string;
  slots: string[];
  needles: Array<{ point: string; kind: TopologyNeedleKind; plugin: string }>;
}

/** debugQuery:assembly 的回程形状。 */
export interface AssemblySnapshot {
  /** 快照生成墙钟戳。 */
  generatedAt: number;
  plugins: PluginTopology[];
  meridians: MeridianTopology[];
}

/** debugQuery:turnState 的回程形状：当前 turn 状态镜像。 */
export interface TurnStateMirror {
  currentTurnId?: string;
  state: TurnState;
  /** 归一化后的最后一个 turn 错误（Error 在发射点拆成 JSON 安全形状）。 */
  lastError?: { name: string; message: string };
}

/** 一个 turn 的时间线留存（timing 聚合器是唯一真相源，debug 只转引用）。 */
export interface TimelineRecord {
  turnId: string;
  segments: TimelineSegment[];
  toolRuns: TimelineToolRun[];
  usage?: LlmUsage;
}

/** debugQuery 四成员的判别联合（query 字段即判别标签）。 */
export type DebugQueryKind = "assembly" | "turnState" | "timeline" | "messages";

/** debug 脏腑 query 的成功回程；available:false 信封由 runtime dispatch 在脏腑缺席时补。 */
export type DebugQuerySuccess =
  | { available: true; query: "assembly"; assembly: AssemblySnapshot }
  | { available: true; query: "turnState"; turn: TurnStateMirror }
  | { available: true; query: "timeline"; timelines: TimelineRecord[] }
  | {
      available: true;
      query: "messages";
      /** 实际取数的 turnId；无活动 turn 且未显式指定时为 null。 */
      turnId: string | null;
      messages: LlmMessage[];
    };

/**
 * eventsReplay 的 in-process gap 信封：环切片发现 afterSeq 已淘汰时，
 * 经 debugResult 事件回程（WS 载体的等价物是 _gap 控制帧，不经本信封）。
 * 客户端收到后丢弃增量幻想，改发 debugQuery 全套快照重建。
 */
export type ReplayGapData = { replayGap: true; oldestSeq: number };

/** debugResult 事件 data 的完整形状：成功回程、脏腑缺席信封或回放 gap 信封。 */
export type DebugResultData =
  | DebugQuerySuccess
  | { available: false }
  | ReplayGapData;
