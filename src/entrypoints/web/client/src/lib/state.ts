/**
 * 客户端 UI state 与 action 形状（β2 M3）。
 *
 * 整个客户端是"投影事件 → 单一不可变 state"的折叠函数：state 只在这里定义，
 * reducer 纯函数集中处理，组件经 useSyncExternalStore 只读订阅，不自己存业务状态。
 * 视图三层枚举（rail/main/drawer）也是纯客户端状态，与服务端无关，localStorage 持久化。
 */
import type { PermissionRequestedPayload } from "../../../../../v2/contract/events.js";
import type {
  AssemblySnapshot,
  BuildDiagnostic,
  DebugSnapshot,
  HelloPayload,
  MaterialEntry,
  TimelineRecord,
  WireTurnState,
  WireUsage,
} from "./contract.js";

/** 侧栏两态：展开 240px / 收缩 56px 图标轨。 */
export type RailMode = "expanded" | "rail";
/** 主区五态互斥：对话常驻，人体库/装配树/部件工作室/装配画布各自全屏独占。 */
export type MainView = "chat" | "body" | "assembly" | "studio" | "canvas";
/** 右抽屉四态：关闭 / 事件流 / 时间线 / 插件挂卡（后三者互斥 tab）。 */
export type DrawerView = "closed" | "events" | "timeline" | "plugins";

export interface ViewState {
  rail: RailMode;
  main: MainView;
  drawer: DrawerView;
}

/** 工具卡片的折叠态：事件通道只给最小字段，正文靠 debugQuery:messages 懒展开。 */
export interface ToolCallView {
  toolCallId: string;
  name: string;
  status: "running" | "finished";
  isError: boolean;
  outputBytes?: number;
  redacted?: boolean;
  truncated?: boolean;
  /** 懒加载的工具正文（点击卡片发 debugQuery:messages 后回填）；未展开时为 undefined。 */
  detail?: unknown;
}

/**
 * 助手消息的有序内容块。
 *
 * 为什么不用"text 字符串 + toolCalls 数组"两个平行桶：ReAct turn 的真实节奏是
 * 文本 → 工具 → 文本交错发生，双桶渲染时工具前后的文本被拼成一整段、工具全部沉底，
 * 时间边界彻底丢失。块数组按投影帧到达序追加，渲染序即事件序（见 reducer 的折叠规则）。
 *
 * 不变量：blocks 只追加、不插入、不重排——text 只合并进尾部 text 块，tool 块一旦
 * append 位置恒定。这是 React key 稳定与 ToolCard 本地展开态不丢失的前提。
 */
export interface TextBlock {
  kind: "text";
  /** 连续 textDelta 的累积文本；出现工具块后自然切断，下一轮文本另起新块。 */
  text: string;
}

export interface ToolBlock {
  kind: "tool";
  call: ToolCallView;
}

export type AssistantBlock = TextBlock | ToolBlock;

interface BaseChatMessage {
  /** 客户端本地单调 id（与导线无关，只用于 React key）。 */
  localId: string;
  /**
   * 消息时间戳（epoch 毫秒，客户端时钟）。
   *
   * 为什么用客户端时钟而不是服务端下发：β2 导线事件本身不带时间字段，而消息也不跨
   * 刷新存活（无会话恢复），"用户发送时刻 / turnStarted 帧到达时刻"已足够表达对话节奏。
   * 时间在 store 入口盖到 action 上、reducer 只做透传——reducer 保持纯函数，不直接
   * 调 Date.now()。环回放/重连重建的消息取的是回放到达时刻，这是 β2 的已知语义边界，
   * 将来协议补服务端事件时间时只换数据来源，渲染层不动。
   */
  createdAt: number;
  turnId?: string;
  status: "pending" | "streaming" | "done" | "aborted" | "error";
  usage?: WireUsage;
  /** turnComplete 的收尾原因（normal / step-limit），error 形状在 error 字段。 */
  reason?: string;
  error?: { name: string; message: string };
}

/**
 * 用户消息：纯文本，无工具可能，不引入 blocks。两个来源：发送时本地乐观插入
 * （无 turnId、pending），随后被 userMessageStarted 帧认领（补 turnId、置 done）；
 * 刷新后无本地态时则由该帧直接重建。
 */
export interface UserChatMessage extends BaseChatMessage {
  role: "user";
  text: string;
}

/** 助手消息：text/tool 块按时间交错，由 turn 生命周期事件折叠。 */
export interface AssistantChatMessage extends BaseChatMessage {
  role: "assistant";
  blocks: AssistantBlock[];
}

export type ChatMessage = UserChatMessage | AssistantChatMessage;

/**
 * 消息内容规模的单调信号（自动贴底 effect 的依赖）：替代旧实现对 message.text.length
 * 的直接访问——blocks 化后 assistant 没有顶层 text 字段。user 取文本长度，
 * assistant 取文本字符数 + 工具块数，保证纯工具 turn 也能触发贴底（旧实现的盲区）。
 */
export function contentSignal(message: ChatMessage): number {
  if (message.role === "user") return message.text.length;
  let signal = 0;
  for (const block of message.blocks) {
    signal += block.kind === "text" ? block.text.length : 1;
  }
  return signal;
}

/** 挂起的权限询问：终态（超时/中断）由 turn 收尾事件清扫，不留可点按钮。 */
export interface PendingPermission {
  requestId: string;
  payload: PermissionRequestedPayload;
}

/** 事件 tail 的一行：seq 为导线序号（无观测人体时恒 0）。 */
export interface EventTailRow {
  seq: number;
  event: string;
  payload: unknown;
}

/** pluginEvent 信封的客户端结构副本（真身见 contract/events.ts 的闭合事件表）。 */
export interface PluginEnvelope {
  plugin: string;
  kind: string;
  payload: unknown;
}

/** 连接灯三态，直接映射 HttpWsCarrier 的 onStatus 回调。 */
export type ConnectionStatus = "connecting" | "open" | "closed";

/**
 * 带 client 半的已装载插件条目（β3 偏差 1：客户端 reducer 自持表，observability 零改动）。
 * 数据源是 pluginLoaded 帧的可选 client 字段；host-only 装载不产生条目，pluginUnloaded
 * 或 host-only 重装载清条目。iframe 宿主（M4）与插件挂卡 tab 只从这张表取数。
 */
export interface ClientPluginEntry {
  name: string;
  ref: string;
  client: { entry: string; artifactHash: string };
}

/**
 * 一次 pluginsBuild 的折叠结果（按插件名存最新一次，覆盖语义）。
 * 与等待者配对不同：等待者保证发指令的组件拿到本次回程，本表让环回放/刷新后
 * 构建面板仍有诊断可显；同名字段与 contract.ts 的 PluginBuildResult 同形。
 */
export interface BuildResultView {
  requestId: string;
  name: string;
  ok: boolean;
  diagnostics: BuildDiagnostic[];
  targets: Array<"host" | "client">;
  bundleBytes?: { host: number; client?: number };
}

export interface ClientState {
  connection: ConnectionStatus;
  hello: HelloPayload | null;
  /** 收到过 _gap：增量幻想失效，等快照三连重建，连接灯转红。 */
  gapPending: boolean;
  turn: {
    currentTurnId?: string;
    state: WireTurnState | "unknown";
    lastError?: { name: string; message: string };
  };
  messages: ChatMessage[];
  permissions: PendingPermission[];
  tail: EventTailRow[];
  tailPaused: boolean;
  /**
   * pluginEvent 信封留痕（spec §4.3 槽位缝的数据源）。β2 无生产消费者，
   * 只做形状校验后的 capped 折叠，渲染与否由 plugin-slots 注册表决定。
   */
  pluginEvents: PluginEnvelope[];
  /**
   * 带 client 半的已装载插件表（β3 偏差 1，按 name 幂等覆盖）。
   * 已知边界：_gap 快照重建不含本表，环淘汰后需下次 reload/pluginLoaded 恢复——
   * 该取舍登记在 β3 dogfood 手册。
   */
  clientPlugins: Record<string, ClientPluginEntry>;
  /** 各插件最近一次构建结果，按插件名覆盖；构建面板的唯一数据源。 */
  buildResults: Record<string, BuildResultView>;
  assembly: AssemblySnapshot | null;
  /** β4 素材目录（materialsResult 折叠，按 plugin+export 幂等）。 */
  materials: MaterialEntry[];
  timelines: TimelineRecord[];
  /** 观测人体是否在场（hello.ringSize !== null）；缺席时三个观测面显空态。 */
  observabilityAvailable: boolean;
  /** 已应用的最大业务帧 seq；重连重叠帧在此闸门去重。 */
  lastSeq: number;
  /**
   * 指令通道的传输级错误（如 409 RuntimeBusyError）。turn 内错误走 turnError，
   * 这里只收"指令没进 dispatcher"的失败，输入框据此显提示并可重试。
   */
  transportError?: string;
  view: ViewState;
}

/** tail 只渲染近 200 行（spec §8.3），折叠时滚动丢弃最老行。 */
export const TAIL_LIMIT = 200;

/** pluginEvent 留痕上限：信封是 UI 数据通道不是日志，50 条足够槽位测试与短期回看。 */
export const PLUGIN_EVENT_LIMIT = 50;

export const INITIAL_STATE: ClientState = {
  connection: "connecting",
  hello: null,
  gapPending: false,
  turn: { state: "unknown" },
  messages: [],
  permissions: [],
  tail: [],
  tailPaused: false,
  pluginEvents: [],
  clientPlugins: {},
  buildResults: {},
  assembly: null,
  materials: [],
  timelines: [],
  observabilityAvailable: false,
  lastSeq: 0,
  view: { rail: "expanded", main: "chat", drawer: "closed" },
};

/**
 * action 判别联合。
 * - frame：WS 业务帧（store 已做 seq 闸门，reducer 内按 event 名二次分派）；
 * - hello/gap/connection：控制通道与连接生命周期，seq 恒 0 不进业务流；
 * - snapshot：挂载期/重建期 debugQuery 三连的回程；
 * - userMessageSent/permissionResolved/toolDetail/view*：纯本地动作。
 */
export type ClientAction =
  // receivedAt 由 store 在帧入口盖戳（Date.now），reducer 透传进消息的 createdAt，
  // 保证 reducer 本身仍是无时钟副作用的纯函数。
  | { type: "frame"; seq: number; event: string; payload: unknown; receivedAt: number }
  | { type: "hello"; payload: HelloPayload }
  | { type: "gap" }
  | { type: "connection"; status: ConnectionStatus }
  | { type: "snapshot"; data: DebugSnapshot }
  | { type: "userMessageSent"; localId: string; text: string; createdAt: number }
  | { type: "permissionResolved"; requestId: string }
  | { type: "toolDetail"; toolCallId: string; detail: unknown }
  | { type: "setTailPaused"; paused: boolean }
  | { type: "setView"; view: Partial<ViewState> }
  | { type: "gapResolved" }
  | { type: "transportError"; message: string }
  | { type: "transportErrorCleared" }
  /** β4 素材目录回程折叠（整体替换为最新一次 materialsResult）。 */
  | { type: "materialsReceived"; items: MaterialEntry[] };
