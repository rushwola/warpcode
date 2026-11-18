/**
 * 投影事件表（α2 入口契约的业务事件）。
 *
 * 与内核 KernelEvents 分层：内核事件讲机制（plugin:xxx、service:xxx、meridian:xxx 一族），
 * 投影事件讲 turn 与产品语义。命名沿用 v1 runtime 词汇以降低迁移成本。
 *
 * 纪律（stage §9.1）：投影事件只向外、不回流——插件不许订阅业务事件来改气，
 * 要影响 turn 只能走穴道针；carrier 不做事件变形，原样投递。
 */
import type { LlmUsage } from "../../llm/provider.js";
import type { MountedInfo, TurnState, TypedEventBus } from "../kernel/index.js";
import type { ToolRiskLevel } from "./qi.js";

/** turn 正常收尾的原因；step-limit 表示触发空转保护。 */
export type TurnCompleteReason = "normal" | "step-limit";

/** 单个段的计时记录；多 step turn 内同一 meridian+slot 重入保留多条。 */
export interface TimelineSegment {
  meridian: string;
  slot: string;
  durationMs: number;
}

/** 单次工具调用的计时记录，isError 与工具卡片的成败标志同源。 */
export interface TimelineToolRun {
  name: string;
  durationMs: number;
  isError: boolean;
}

/**
 * 权限询问的投影载荷（判别联合）。
 * α2 只有插件信任一类；α3 工具脉加入 tool_confirm，两者共用同一个 PermissionGate
 * 回路与 respondPermission 指令，靠 kind 区分渲染与文案。
 */
export type PermissionRequestedPayload =
  | {
      /** 入口应答时原样带回的配对 id。 */
      requestId: string;
      kind: "plugin_trust";
      /** 待确认的插件名。 */
      plugin: string;
      /** 待确认代码的构建产物 hash（sha256，绑定实际执行的 bundle 而非入口源文件）。 */
      hash: string;
    }
  | {
      requestId: string;
      kind: "tool_confirm";
      /** 待确认的工具名（如 bash）。 */
      tool: string;
      /** 权限经算出的风险分级，UI 据此选择提示样式。 */
      risk: Extract<ToolRiskLevel, "workspace_write" | "network_or_external">;
      /** 问句标题（短）。 */
      title: string;
      /** 问句详情（如完整 bash 命令）。 */
      detail: string;
    };

/**
 * 运行日志级别（β2 logger 脏腑与 logEntry 投影共用）。
 * 与内核 KernelLogger 的 debug/info/warn/error 四档对齐，定义在契约层是因为
 * logEntry 要经 HTTP/WS 跨进程投递，级别词汇属于冻结的导线协议而非插件内部细节。
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * 投影事件目录（β2 定稿 17 → 24；β2 dogfood 增补 24 → 25；β3 浏览器编程增补 25 → 26）。
 *
 * 冻结语义（jingluo §11.2 "全量目录"纪律）：自 β2 起，本表既有成员**只允许增补
 * 可选字段，不允许改名、改语义或删除**；新事件随时可增，事件名一经发布即导线协议。
 * 读类型即知系统能向外投影什么；契约快照测试（test/v2/contract/projection-catalog.test.ts）
 * 把全量名单钉死，任何漂移都会红盘。
 *
 * payload 一律用 JSON 安全的对象形态（区别于 v1 部分元组形态）：时间戳用 number、
 * Error 在发射点归一化为 {name,message}，保证 HTTP/WS 序列化无语义漂移。
 */

/**
 * 构建诊断（β3）：esbuild 失败在 loader 边界归一化后的编辑器可用形状。
 * 与 REPL 字符串消息同源——formatLoadError 也消费本结构拼文本，杜绝两条错误管线漂移。
 */
export interface BuildDiagnostic {
  /** 插件目录相对路径；外部依赖（node_modules）等无法归属插件的错误给空串。 */
  file: string;
  /** 1-based 行号；无定位信息的错误给 0。 */
  line: number;
  /** 1-based 列号；无定位信息的错误给 0。 */
  column: number;
  /** 下划线跨度（字符数），供 CodeMirror lint 装饰；esbuild 无此信息时省略。 */
  length?: number;
  /** 诊断文本。 */
  text: string;
  /** 出错行源码，编辑器浮层展示；esbuild 无此信息时省略。 */
  lineText?: string;
  /** 诊断来自哪一半构建：host 半（node 平台）或 client 半（browser 平台）。 */
  target: "host" | "client";
}
export interface ProjectionEvents extends Record<string, unknown> {
  // —— turn 生命周期 ——
  /**
   * 用户文本上总线（β2 dogfood 增补）：turn-runner 在 turnStarted 之前发射，
   * 发射序即对话序，环回放时客户端按序重建出"先用户、后助手"的完整时间线。
   * 此前用户气泡只存在于客户端本地乐观态，一刷新就只剩助手消息；本帧让用户文本
   * 获得与助手消息完全对称的环内存活窗口（仍受环容量约束，磁盘持久化是 RC1 的事）。
   */
  userMessageStarted: { turnId: string; text: string };
  turnStarted: { turnId: string };
  textDelta: { text: string };
  usage: { usage: LlmUsage };
  turnComplete: { turnId: string; reason: TurnCompleteReason };
  turnAborted: { turnId: string };
  /**
   * turn 异常收口。error 在发射点即归一化为 {name,message}：投影载荷要过
   * HTTP/WS 导线，Error 实例经 JSON.stringify 会丢成 `{}`，双载体逐事件相等
   * 要求两载体在这一帧拿到同形数据；原始 Error 只走 carrier.send 的 rejection 通道。
   */
  turnError: { turnId: string; error: { name: string; message: string } };
  statusChanged: { state: TurnState };
  // —— 工具脉（α3）——
  /** 工具脉 claim 段认领到工具、即将进入 guardedExecute 时投影。 */
  toolCallStarted: { toolCallId: string; name: string };
  /**
   * 单次工具调用收口（含拒绝/未知工具/异常归一化）。载荷不带正文：
   * 完整内容在 sessions 桶可查，事件通道只传 UI 卡片所需的最小字段，保持 WS 帧小尺寸。
   */
  toolCallFinished: {
    toolCallId: string;
    name: string;
    isError: boolean;
    /** 脱敏截断后的正文规模（字节数按字符串 length 估算，不做 Buffer 编码）。 */
    outputBytes: number;
    redacted: boolean;
    truncated: boolean;
  };
  // —— 权限回路 ——
  permissionRequested: PermissionRequestedPayload;
  // —— 装配（loader）——
  /**
   * β3 增补可选 client：插件带 clientEntry 且 client 半构建成功时携带其入口与联合
   * 产物 hash，客户端据此决定是否挂沙箱 iframe；host-only 插件不含此字段，旧消费者无感。
   */
  pluginLoaded: {
    name: string;
    ref: string;
    client?: { entry: string; artifactHash: string };
  };
  pluginUnloaded: { name: string; ref: string };
  /**
   * β3 增补可选 diagnostics：启动期装配失败也带结构化诊断，工作室可直接跳位排错；
   * message 字符串保留，REPL 与旧客户端继续只消费它。
   */
  pluginLoadError: {
    name?: string;
    message: string;
    diagnostics?: BuildDiagnostic[];
  };
  pluginTrustDenied: { name?: string; message: string };
  /** 查询类指令的应答：与 pluginsList 指令的 requestId 配对。 */
  pluginList: { requestId: string; plugins: MountedInfo[] };
  /**
   * β3 新增（第 26 个）：pluginsBuild 指令的应答，按 requestId 配对。
   * 只构建不装载——不触发信任询问、不动态 import，供编辑器在 reload 前看诊断。
   */
  pluginBuildResult: {
    requestId: string;
    name: string;
    ok: boolean;
    /** 归一化诊断；ok:true 时为空数组。 */
    diagnostics: BuildDiagnostic[];
    /** 本次实际跑过构建的半（host 必在，client 视 clientEntry 而定）。 */
    targets: Array<"host" | "client">;
    /** 成功时两半产物的字节数，供工作室绿条展示。 */
    bundleBytes?: { host: number; client?: number };
  };
  // —— 配置 ——
  configChanged: { namespace: string };
  /**
   * 查询类指令的应答：与 configGet 指令的 requestId 配对。
   * β3 增补可选 namespaces：仅 configNamespaces 指令的应答携带，configGet 应答不带。
   */
  configResult: {
    requestId: string;
    values: Record<string, unknown>;
    namespaces?: string[];
  };
  /**
   * β4 素材目录查询应答：与 materialsQuery 指令按 requestId 配对。
   * 条目是已挂载插件命名原语的纯数据视图，供画布素材面板渲染。
   */
  materialsResult: {
    requestId: string;
    items: Array<{
      plugin: string;
      export: string;
      kind: "needle" | "segment" | "service";
      title: string;
      description?: string;
      needleKind?: "observe" | "wrap" | "short-circuit" | "insert";
      suggest?: { meridian: string; point: string };
    }>;
  };
  /**
   * β4 画布保存成功广播：携带三段指纹，多标签页/REPL 据此重拉装配。
   * 无 requestId——assemblySave 是写指令，本事件是写后的状态广播而非查询回程。
   */
  assemblySaved: {
    pluginCount: number;
    meridianCount: number;
    bindingCount: number;
  };
  /** β4 装配模板列表查询回程，与 assemblyTemplateList 指令按 requestId 配对。 */
  templateListResult: {
    requestId: string;
    templates: Array<{ id: string; label: string }>;
  };
  // —— 观控（β2）——
  /** 段体进入：bridge 转译内核 meridian:segment:enter，补当前 turnId 与墙钟戳。 */
  segmentEnter: { turnId: string; meridian: string; slot: string; ts: number };
  /** 段体离开：与 segmentEnter 配对，timing 聚合据此算段耗时。 */
  segmentLeave: { turnId: string; meridian: string; slot: string; ts: number };
  /** 一次经络运行收口：转译 meridian:run:end，嵌套深度与耗时同帧给出。 */
  meridianRun: {
    turnId: string;
    meridian: string;
    depth: number;
    durationMs: number;
    aborted: boolean;
  };
  /**
   * 整 turn 时间线聚合：timing 聚合器在 turnComplete 之前发射（发射时机由根中脉
   * depth-1 的 meridian:run:end 调用栈保证，不依赖订阅者投递次序）。
   * usage 缺省表示该 turn 没有模型调用（如纯工具短路）。
   */
  turnTimeline: {
    turnId: string;
    segments: TimelineSegment[];
    toolRuns: TimelineToolRun[];
    usage?: LlmUsage;
  };
  /** 运行日志一条：logger 脏腑的 projection-sink 经级别门限/节流后投递。 */
  logEntry: {
    level: LogLevel;
    message: string;
    /** 结构化上下文（可选），只允许 JSON 安全形状。 */
    context?: Record<string, unknown>;
    ts: number;
  };
  /**
   * 插件自定义 UI 数据的唯一扩展通道（β2 只开缝、不装门）：插件想让 client 半
   * 画东西只能发这个信封，不许私开投影事件名，闭合类型表纪律不破坏。
   */
  pluginEvent: { plugin: string; kind: string; payload: unknown };
  /**
   * 观控查询回程：与 debugQuery 指令的 requestId 配对。data 形状由 query kind 决定，
   * 契约层保持 unknown 信封，具体判别联合在 observability 插件内收窄。
   */
  debugResult: { requestId: string; data: unknown };
}

/**
 * 投影事件名全量目录（β2 冻结名单）。
 *
 * 单一事实源：server fan-out 订阅、node 侧测试统一从这里取名，消灭手抄副本漂移；
 * web client 受边界规则五 b 限制不能做值导入，在 client 内维护一份 satisfies 锁定的
 * 字面量副本。as const + satisfies 让漏写/改名在编译期红盘，运行时又是普通字符串数组。
 */
export const PROJECTION_EVENT_NAMES = [
  // turn 生命周期（userMessageStarted 必须排在 turnStarted 前：名单顺序也是
  // 订阅/fan-out 的枚举序，虽投递次序最终由发射点决定，顺序对齐语义可避免读码误解）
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
  // β3 浏览器编程：只构建不装载的检查回程（语义属装配段，紧跟 pluginList）
  "pluginBuildResult",
  // 配置
  "configChanged",
  "configResult",
  // β4 装配工作台：素材目录查询回程、画布保存广播、模板列表
  "materialsResult",
  "assemblySaved",
  "templateListResult",
  // 观控（β2 新增的 7 个）
  "segmentEnter",
  "segmentLeave",
  "meridianRun",
  "turnTimeline",
  "logEntry",
  "pluginEvent",
  "debugResult",
] as const satisfies readonly (keyof ProjectionEvents)[];

/**
 * 投影总线实例类型。
 *
 * 内核的 ctx.emit 只接受 KernelEvents（机制事件），业务投影无处可发，
 * 因此宿主另建一个 TypedEventBus<ProjectionEvents>，作为机制脏腑 `projection`
 * 注册，段体经 qi.zang.projection.emit(...) 发射。复用内核泛型总线保证
 * "订阅者异常不回抛发射方"的流外隔离语义。
 */
export type ProjectionBus = TypedEventBus<ProjectionEvents>;
