/**
 * v2 经络内核公共类型（α1）。只放"形状"，不放运行时逻辑（symbol 常量除外）。
 * 内核零业务依赖：不 import src/ 下任何 v1 模块，也不引入第三方包。
 */
// type-only 环形导入：event-bus 同时导入本文件的 KernelEvents，类型编译期擦除，无运行时环。
import type { TypedEventBus } from "./event-bus.js";
// type-only 环形导入：scope 反过来导入本文件的 Disposer，同样编译期擦除，无运行时环。
import type { EffectSnapshot } from "./scope.js";

/** 可撤销资源：插件卸载时由 EffectScope 逆序调用，允许异步清理。 */
export type Disposer = () => void | Promise<void>;
/** 同步或异步返回值。 */
export type Awaitable<T> = T | Promise<T>;

/**
 * 脏腑定位器（qi.zang），实现是 ServiceRegistry.createLocator 生产的 Proxy。
 * 严格读取 `zang.xxx`：未注册抛 ServiceNotFoundError——必需脏腑走错路要 loud fail；
 * `zang.try("xxx")`：缺失返回 undefined，只用于能力开关型脏腑（典型：未配置 webSearch
 * 时无搜索服务），缺失时代码路径必须有明确降级分支。
 */
export interface ServiceLocator {
  readonly [key: string]: unknown;
  try(key: string): unknown | undefined;
}

/** 内核只读日志设施；由 Kernel 注入，插件不能替换或绕过。 */
export interface KernelLogger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/**
 * 脏腑工厂：首次被 resolve 时懒构造，入参 zang 绑定当前装配快照，
 * 保证一次构造内部解析出的依赖都落在同一版本，不跨热替换边界。
 * 参数名 c = 构造上下文（construction context），不是 Qi：脏腑是跨 turn 单例，
 * 构造期没有 turn/messages，故只发 zang + logger 最小两件套（详见 docs/readthrough/）。
 */
export type ServiceFactory<T> = (c: { zang: ServiceLocator; logger: KernelLogger }) => Awaitable<T>;

/** 服务注册选项。 */
export interface ServiceOptions {
  /** 依赖的其他脏腑 key：构造拓扑序、dispose 逆序、缺失快速失败、循环检测。 */
  inject?: string[];
  /** 可选销毁钩子（断连、清定时器）；从未被构造的服务不会调用它。 */
  dispose?: (instance: unknown) => Awaitable<void>;
}

/**
 * 装配引用：一次在飞 run（flight）或 turn 级快照句柄的身份。
 * 进入服务 record 的 dependents 集合，集合排空后旧版本才允许 dispose。
 */
export interface FlightRef {
  readonly id: number;
}

/** turn 级装配快照句柄；turn 内经 qi.zang 用它绑定的 locator，结束必须 release。 */
export interface AssemblyHandle {
  readonly zang: ServiceLocator;
  /** 释放句柄；此后被替换下来的旧版本才可被 dispose。幂等。 */
  release(): void;
}

/**
 * 内核内部字段的 symbol key，挂在 Qi / locator 上但不出现在字面属性表面。
 * 用 symbol 而非字符串是为了避免与业务字段撞名；插件代码不应读写。
 */
export const MERIDIAN_DEPTH: unique symbol = Symbol("meridian.depth"); // Qi：当前经络嵌套深度
export const MERIDIAN_RECURSION: unique symbol = Symbol("meridian.recursion"); // Qi：同名中脉递归次数
export const ROOT_MERIDIAN: unique symbol = Symbol("meridian.root"); // Qi：最外层经络名，判定同名递归 vs 异名嵌套
export const DEPTH_SAVE_STACK: unique symbol = Symbol("meridian.depth-stack"); // Qi：递归进入时保存被覆写的嵌套深度
export const LOCATOR_SNAPSHOT: unique symbol = Symbol("locator.snapshot"); // locator：绑定的服务快照，Kernel 据此识别 turn 句柄

/** turn 状态机（α1 只定形，状态迁移由 α2 驱动插件维护）。 */
export type TurnState = "idle" | "running" | "waiting_permission" | "aborting" | "error" | "done";

/**
 * 气：经络中唯一流动的数据形状（jingluo §4.2）。
 * 核心字段闭合，特性扩展走命名空间/子气而非给本接口加字段（纪律见 stage 文档 §4）。
 * α1 没有 LLM/业务，messages 用泛型占位，α2 收窄为 LlmMessage[]。
 */
export interface Qi<TMessages = unknown> {
  /** 内容通道：一切模型可见的注入/产出都是消息，不是散字段。 */
  messages: TMessages[];
  /** turn 状态：id、状态机、协作式取消信号（穿透到所有段与针）。 */
  turn: { id: string; state: TurnState; abort: AbortSignal };
  /** 神气相合的步序计数，由驱动插件维护（α2）；α1 只定形。 */
  step: { index: number };
  /** 脏腑定位器；背后是服务注册表查找，非裸属性。 */
  zang: ServiceLocator;
  decision?: unknown; // 谋段产物（神），α2 起用
  results?: unknown[]; // 行段产物（精），α3 起用
  readonly [MERIDIAN_DEPTH]?: number;
  readonly [MERIDIAN_RECURSION]?: number;
  readonly [ROOT_MERIDIAN]?: string;
  readonly [DEPTH_SAVE_STACK]?: number[];
}

/**
 * 针的四种语义（jingluo §4.2）。
 *
 * 关键不变量：四种 kind 在机制上完全等价——都是同一个洋葱中间件签名，
 * compose 引擎不按 kind 分支，short-circuit 也只是"不调 next()"的自然结果。
 * kind 是自声明的意图元数据，随 meridian:needle:added 事件进入观控快照，
 * 服务于代码阅读与挂载点审查；内核不做"observe 不得改气"之类的运行时强制。
 *
 * - observe（观察）：下行/上行各看一眼，意图上不改流。典型：审计落盘、计时、诊断采样。
 *   注意它仍在流内、被 await，能阻塞或中断 turn——这与流外 fire-and-forget 的
 *   events.subscribe 有本质区别（jingluo §4.2：要影响 turn 用 observe，UI 渲染/打点用 subscribe）。
 * - wrap（包裹改写）：改气后调 next() 放行，或在 next() 返回后包裹其结果。
 *   典型：before:mou 改写待发 messages（取代 v1 散在 assembler.ts 的拼装）、给下游套超时/错误边界。
 * - short-circuit（短路拦截）：不调 next()，下游（含后续槽位）全部跳过、直接折回。
 *   典型：工具脉 before:guardedExecute 上的 PermissionGate / bash-risk / reference 写保护；
 *   拒绝结果由针自己写入气、拒绝审计也在针内完成（α1 不引入 finally 语义针，见规格 §11）。
 * - insert（内容注入）：往 qi.messages push 新内容后放行。典型：before:ru / before:cai
 *   注入记忆、todo、活动上下文、工具目录。一切模型可见内容必须走 messages
 *   （红线 6：进消息才能落 session log、才可回放），不许经自定义字段私相授受。
 *
 * observe/short-circuit 本质是 wrap 的特例，拆成四类只为让挂载意图自解释。
 */
export type NeedleKind = "observe" | "wrap" | "short-circuit" | "insert";

/** 针处理器：洋葱中间件。await next() 之前是下行，之后是上行折回；不调 next() 即短路。 */
export type NeedleHandler = (qi: Qi, next: () => Promise<void>) => Awaitable<void>;
/** 段体处理器：经络槽位的主体逻辑，不接收 next（段内不能自行决定流向）。 */
export type SegmentHandler = (qi: Qi) => Awaitable<void>;

/**
 * 插件上下文：插件影响系统的唯一把手（jingluo §4.4 API 闭合）。
 * 每个注册动词的返回 Disposer 都由所属插件的 EffectScope 自动托管，插件无法手动管理撤销。
 */
export interface PluginContext {
  /** 注册脏腑（懒构造单例）；同名同属主再注册 = 替换。 */
  service<T>(key: string, factory: ServiceFactory<T>, opts?: ServiceOptions): void;
  defineMeridian(name: string, slots: string[]): void;
  segment(meridian: string, slot: string, impl: SegmentHandler): void;
  /** 替换段体（外围针栈保留）。 */
  replaceSegment(meridian: string, slot: string, impl: SegmentHandler): void;
  /** 在穴道扎针；kind 是自声明意图，机制上四种语义等价。 */
  on(meridian: string, point: string, opts: { kind: NeedleKind }, handler: NeedleHandler): void;
  /** 在段体内跑另一条经络（嵌套/递归，深度由内核限制）。 */
  runMeridian(name: string, qi: Qi): Promise<void>;
  /** 发射内核事件（投影通道，订阅者异常被总线隔离）。 */
  emit<K extends keyof KernelEvents>(event: K, payload: KernelEvents[K]): void;
  /** 订阅内核事件，退订随插件卸载自动完成。 */
  subscribe<K extends keyof KernelEvents>(event: K, handler: (payload: KernelEvents[K]) => void): void;
  readonly logger: KernelLogger;
}

/** 插件：唯一可 mount/unmount 的装载单位（jingluo §5.3）。 */
export interface Plugin {
  readonly name: string;
  setup(ctx: PluginContext): Awaitable<void>;
}

/** 已挂载插件的只读诊断视图（α2 listMounted 用）。 */
export interface MountedInfo {
  /** 插件名（Plugin.name）。 */
  name: string;
  /** 该插件 EffectScope 当前托管的资源诊断快照（α1 effects() 已产出）。 */
  effects: EffectSnapshot[];
}

/** 内核对外契约；入口层未来只经此接口与 v2 交互。 */
export interface Kernel {
  createPlugin(name: string, setup: (ctx: PluginContext) => Awaitable<void>): Plugin;
  mount(plugin: Plugin): Promise<void>;
  unmount(plugin: Plugin): Promise<void>;
  /**
   * 只读装配查询：当前已 mount 的插件及其资源快照，顺序即 mount 顺序。
   * 每次返回新数组（浅拷贝），调用方改不到内核状态；不暴露 Plugin 对象与卸载句柄，
   * 卸载只走 unmount/loader 编排，防止入口绕过装配清单直接操作内核。
   */
  listMounted(): readonly MountedInfo[];
  /** 取 turn 级装配快照句柄。 */
  snapshot(): AssemblyHandle;
  /**
   * 预热脏腑：在当前装配快照上触发懒构造。locator 的属性读取是同步的、只返回已构造
   * 实例，因此驱动需要在 turn 前用本方法把本 turn 依赖的脏腑一次性构造好（规格 §11.4）。
   */
  preheat(...keys: string[]): Promise<void>;
  /**
   * 枚举当前活表的全部脏腑 key（α3 新增，α3 内唯一的内核增量）。
   * 返回新数组，调用方 mutate 不影响内核；退役中的同名旧 record（tombstone）不可见。
   * 供能力发现型脏腑（典型：工具注册表扫描 `tool:` 前缀）与驱动条件预热使用。
   */
  serviceKeys(): string[];
  /** 直接跑经络（驱动插件 / 测试用）。 */
  runMeridian(name: string, qi: Qi): Promise<void>;
  readonly events: TypedEventBus<KernelEvents>;
  /** 当前在飞 run 数量（观控/测试用）。 */
  readonly flightCount: number;
}

/**
 * 内核自观测事件表（红线 8：内核自己也要在自己的事件流里可见）。
 * 按域分前缀：plugin:* / service:* / meridian:* / kernel:*。
 * β2 观控脏腑定稿完整目录，α1 只发这张最小集合；业务事件（textDelta 等）不在内核。
 */
export interface KernelEvents extends Record<string, unknown> {
  "plugin:mounted": { name: string };
  "plugin:unmounted": { name: string };
  "plugin:mount:error": { name: string; error: unknown };
  "service:registered": { key: string; plugin: string };
  "service:replaced": { key: string; plugin: string };
  "service:disposed": { key: string };
  "meridian:defined": { name: string; slots: string[] };
  "meridian:segment:bound": { meridian: string; slot: string };
  "meridian:segment:replaced": { meridian: string; slot: string };
  "meridian:needle:added": { meridian: string; point: string; kind: NeedleKind; plugin: string };
  "meridian:needle:removed": { meridian: string; point: string; kind: NeedleKind; plugin: string };
  "meridian:run:start": { meridian: string; depth: number };
  "meridian:run:end": { meridian: string; depth: number; durationMs: number; aborted: boolean; error?: unknown };
  "meridian:segment:enter": { meridian: string; slot: string };
  "meridian:segment:leave": { meridian: string; slot: string };
  /** 总线派发的唯一 chokepoint 事件；派发它本身不再递归触发，防无限循环。 */
  "kernel:event:dispatched": { event: string; payload: unknown };
  /** 订阅者异常、teardown 失败等一切内核内部错误的收口事件。 */
  "kernel:error": { error: unknown; context?: string };
}
