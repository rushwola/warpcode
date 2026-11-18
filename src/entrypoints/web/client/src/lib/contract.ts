/**
 * 客户端侧的导线契约字面量副本（β2 M3）。
 *
 * 边界规则五 b：client 半只允许对 src/v2/contract 做顶层类型-only 导入语句，
 * 不能值导入 PROJECTION_EVENT_NAMES（运行时代理会进 bundle 且破坏依赖方向）。
 * 因此这里维护一份 satisfies 锁定的字面量副本——漏写/改名在编译期红盘，
 * 与服务端单一事实源的形状一致性另由 boundary 测试与双载体符合性测试站岗。
 */
import type { ProjectionEvents } from "../../../../../v2/contract/events.js";

/** 29 个投影事件名的客户端副本；顺序与 contract/events.ts 的 PROJECTION_EVENT_NAMES 对齐。 */
export const CLIENT_EVENT_NAMES = [
  // turn 生命周期
  "userMessageStarted",
  "turnStarted",
  "textDelta",
  "usage",
  "turnComplete",
  "turnAborted",
  "turnError",
  "statusChanged",
  // 工具脉
  "toolCallStarted",
  "toolCallFinished",
  // 权限回路
  "permissionRequested",
  // 装配
  "pluginLoaded",
  "pluginUnloaded",
  "pluginLoadError",
  "pluginTrustDenied",
  "pluginList",
  // β3 浏览器编程：只构建不装载的检查回程
  "pluginBuildResult",
  // 配置
  "configChanged",
  "configResult",
  // β4 装配工作台：素材目录查询回程、画布保存广播、模板列表
  "materialsResult",
  "assemblySaved",
  "templateListResult",
  // 观控
  "segmentEnter",
  "segmentLeave",
  "meridianRun",
  "turnTimeline",
  "logEntry",
  "pluginEvent",
  "debugResult",
] as const satisfies readonly (keyof ProjectionEvents)[];

/** token 用量的结构副本（v1 LlmUsage 在 contract 之外，client 不可见，按导线形状复制）。 */
export interface WireUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** turn 状态枚举的结构副本（真身在内核 kernel/types，client 边界不可达）。 */
export type WireTurnState =
  | "idle"
  | "running"
  | "waiting_permission"
  | "aborting"
  | "error"
  | "done";

/** _hello 控制帧载荷（与 ws-hub.ts 的 WireHello 同构，跨边界复制形状）。 */
export interface HelloPayload {
  serverTs: number;
  /** 无观测人体时为 null：三个观测视图据此显空态，对话视图不受影响。 */
  ringSize: number | null;
  workspace: string;
}

/** 装配拓扑快照（结构副本，真身见 observability/types.ts 的 AssemblySnapshot）。 */
export interface AssemblySnapshot {
  generatedAt: number;
  plugins: Array<{
    name: string;
    resourceCount: number;
    services: string[];
    meridians: string[];
    segments: Array<{ meridian: string; slot: string; replaced: boolean }>;
    needles: Array<{ meridian: string; point: string }>;
    subscriptions: string[];
    effects: Array<{ label?: string; settled: boolean }>;
  }>;
  meridians: Array<{
    name: string;
    ownerPlugin: string;
    slots: string[];
    needles: Array<{ point: string; kind: string; plugin: string }>;
  }>;
}

/** turn 时间线记录（结构副本，真身见 observability/types.ts 的 TimelineRecord）。 */
export interface TimelineRecord {
  turnId: string;
  segments: Array<{ meridian: string; slot: string; durationMs: number }>;
  toolRuns: Array<{ name: string; durationMs: number; isError: boolean }>;
  usage?: WireUsage;
}

/** debugQuery 回程的判别联合（结构副本；available:false 是观测人体缺席信封）。 */
export type DebugSnapshot =
  | { available: true; query: "assembly"; assembly: AssemblySnapshot }
  | {
      available: true;
      query: "turnState";
      turn: {
        currentTurnId?: string;
        state: WireTurnState;
        lastError?: { name: string; message: string };
      };
    }
  | { available: true; query: "timeline"; timelines: TimelineRecord[] }
  | { available: true; query: "messages"; turnId: string | null; messages: unknown[] }
  | { available: false };

/**
 * 构建诊断的结构副本（真身见 contract/events.ts 的 BuildDiagnostic）。
 * 规则五 b 下 client 不做值导入，导线形状在本文件手抄并由 satisfies 锁编译期。
 */
export interface BuildDiagnostic {
  file: string;
  line: number;
  column: number;
  length?: number;
  text: string;
  lineText?: string;
  target: "host" | "client";
}

/** pluginsBuild 指令回程 pluginBuildResult 的载荷副本。 */
export interface PluginBuildResult {
  requestId: string;
  name: string;
  ok: boolean;
  diagnostics: BuildDiagnostic[];
  targets: Array<"host" | "client">;
  bundleBytes?: { host: number; client?: number };
}

/** β4 素材目录条目副本（真身见 loader/assembly-materials.ts 的 MaterialEntry）。 */
export interface MaterialEntry {
  plugin: string;
  export: string;
  kind: "needle" | "segment" | "service";
  title: string;
  description?: string;
  needleKind?: "observe" | "wrap" | "short-circuit" | "insert";
  suggest?: { meridian: string; point: string };
}

/** β4 assemblySave 指令载荷副本（真身见 contract/commands.ts）。 */
export interface SaveAssemblyCommand {
  plugins: Array<{ ref: string; enabled?: boolean }>;
  meridians: unknown[];
  bindings: unknown[];
}
