import { TypedEventBus } from "./event-bus.js";
import { EffectScope } from "./scope.js";
import { MeridianRegistry, compose, enterDepth, leaveDepth } from "./meridian.js";
import { ServiceRegistry } from "./service-registry.js";
import { PluginMountError, MeridianAbortError } from "./errors.js";
import { runBody, type BodyEngineSpec, type BodyRunOutcome } from "./body-engine.js";
import type {
  AssemblyHandle,
  Awaitable,
  FlightRef,
  Kernel as KernelContract,
  KernelEvents,
  KernelLogger,
  MountedInfo,
  Plugin,
  PluginContext,
  Qi,
} from "./types.js";

/** 默认日志：带 [kernel] 前缀直转 console；α2 可由装配层替换为结构化日志。 */
const consoleLogger: KernelLogger = {
  debug: (...args) => console.debug("[kernel]", ...args),
  info: (...args) => console.info("[kernel]", ...args),
  warn: (...args) => console.warn("[kernel]", ...args),
  error: (...args) => console.error("[kernel]", ...args),
};

/**
 * 经络内核：装配根与 turn 安全的守门人。
 * 自身不持业务状态，只编排四个机制件——事件总线、两个注册表、插件作用域；
 * flight 计数 + 装配快照保证在飞 run 期间的 mount/unmount/replace 不影响本次执行。
 */
export class Kernel implements KernelContract {
  readonly events = new TypedEventBus<KernelEvents>();
  private readonly logger = consoleLogger;
  private readonly services: ServiceRegistry;
  private readonly meridians: MeridianRegistry;
  /** 已装载插件 → 其作用域；unmount 只需 scope（ctx 是一次性 setup 入参，无需留存）。 */
  private readonly mounted = new Map<Plugin, EffectScope>();
  private flightSeq = 0;
  private activeFlights = 0;

  constructor() {
    // registry 只收最小 hooks，不依赖总线类型，避免 registry → bus 的类型环。
    const hooks = {
      emit: (event: string, payload: unknown) =>
        this.events.emit(event as keyof KernelEvents, payload as never),
      logger: this.logger,
    };
    this.services = new ServiceRegistry(hooks);
    this.meridians = new MeridianRegistry(hooks);
  }

  get flightCount(): number {
    return this.activeFlights;
  }

  createPlugin(name: string, setup: (ctx: PluginContext) => Awaitable<void>): Plugin {
    return { name, setup };
  }

  async mount(plugin: Plugin): Promise<void> {
    if (this.mounted.has(plugin)) throw new Error(`插件 "${plugin.name}" 已装载，不能重复 mount`);
    const scope = new EffectScope((error) => {
      this.events.emit("kernel:error", { error, context: `plugin:${plugin.name}:dispose` });
    });
    const ctx = this.createContext(scope, plugin.name);
    this.mounted.set(plugin, scope);
    try {
      await plugin.setup(ctx);
    } catch (error) {
      // 回滚已收集的注册；teardown 内每笔失败已由 scope 的 onError 逐笔上报，
      // 这里吞掉 AggregateError 是为了让 mount 的拒绝原因永远是 setup 原始错误。
      try {
        await scope.dispose();
      } catch {
        /* 见上注 */
      }
      this.mounted.delete(plugin);
      this.events.emit("plugin:mount:error", { name: plugin.name, error });
      throw new PluginMountError(plugin.name, { cause: error });
    }
    this.events.emit("plugin:mounted", { name: plugin.name });
  }

  async unmount(plugin: Plugin): Promise<void> {
    const scope = this.mounted.get(plugin);
    if (!scope) throw new Error(`插件 "${plugin.name}" 未装载`);
    // 先摘表防重入；dispose 失败则不发 unmounted（失败的卸载不能宣称成功）。
    this.mounted.delete(plugin);
    await scope.dispose();
    this.events.emit("plugin:unmounted", { name: plugin.name });
  }

  listMounted(): readonly MountedInfo[] {
    // Map 插入序即 mount 序；展开成新数组、effects() 也每次返回新数组，
    // 双重拷贝保证调用方的任何 mutate 都写不回内核状态，且不暴露 Plugin 对象本身。
    return [...this.mounted.entries()].map(([plugin, scope]) => ({
      name: plugin.name,
      effects: scope.effects(),
    }));
  }

  async preheat(...keys: string[]): Promise<void> {
    // 用一次性快照触发构造；构造结果缓存在 record 上，后续快照读到的是同一单例。
    const snap = this.services.capture();
    for (const key of keys) await this.services.resolveIn(snap, key);
  }

  /**
   * 枚举当前活表的全部脏腑 key（α3）：工具脉的 ToolRegistryZang 用它发现 `tool:*` 服务，
   * 驱动插件也用它做条件预热（工具脉未装载时不 preheat 不存在的 "tools" 脏腑）。
   * 纯读、不构造实例；委托 registry 保证 tombstone 不可见、返回值是一次性新数组。
   */
  serviceKeys(): string[] {
    return this.services.keys();
  }

  snapshot(): AssemblyHandle {
    const snap = this.services.capture();
    const ref: FlightRef = { id: ++this.flightSeq };
    this.services.retain(snap, ref);
    let released = false;
    return {
      zang: this.services.createLocator(snap),
      release: () => {
        if (released) return;
        released = true;
        this.services.release(snap, ref);
      },
    };
  }

  /**
   * 主循环引擎（v2.1-L1）：按 spec 反复跑主脉直到 shouldContinue 收口。
   * 薄委托给 body-engine 纯函数，本类不持有循环状态，便于无 Kernel 实例的单测。
   */
  async runBody<Q extends Qi>(qi: Q, spec: BodyEngineSpec<Q>): Promise<BodyRunOutcome> {
    return runBody(this, qi, spec);
  }

  async runMeridian(name: string, qi: Qi): Promise<void> {
    // 先做经络查找：不存在就直接失败，不产生 flight/快照副作用。
    const meridianSnap = this.meridians.capture(name);

    // turn 句柄定位器优先（qi.zang 已绑定快照则复用，保证同一 turn 跨多 run 稳定）；
    // 否则现场抓快照并在 finally 还原调用方原 locator。
    const bound = this.services.locatorSnapshot(qi.zang);
    const snap = bound ?? this.services.capture();
    const previousZang = qi.zang;
    const restoreZang = !bound;
    if (restoreZang) qi.zang = this.services.createLocator(snap);

    const ref: FlightRef = { id: ++this.flightSeq };
    this.services.retain(snap, ref);
    this.activeFlights++;

    let entered = false;
    let depth = 0;
    let runError: unknown;
    let aborted = false;
    const startedAt = Date.now();
    try {
      depth = enterDepth(qi, name);
      entered = true;
      this.events.emit("meridian:run:start", { meridian: name, depth });
      const runner = compose(name, meridianSnap.steps, {
        onEnter: (slot) => this.events.emit("meridian:segment:enter", { meridian: name, slot }),
        onLeave: (slot) => this.events.emit("meridian:segment:leave", { meridian: name, slot }),
      });
      await runner(qi);
    } catch (error) {
      runError = error;
      aborted = error instanceof MeridianAbortError;
      // 错误既要进事件流（观控可见）也要原样上抛（调用方决策），两路都不吞。
      this.events.emit("kernel:error", { error, context: `meridian:${name}` });
      throw error;
    } finally {
      if (entered) leaveDepth(qi, name);
      this.services.release(snap, ref);
      this.activeFlights--;
      if (restoreZang) qi.zang = previousZang;
      this.events.emit("meridian:run:end", {
        meridian: name,
        depth,
        durationMs: Date.now() - startedAt,
        aborted,
        ...(runError !== undefined ? { error: runError } : {}),
      });
    }
  }

  /** 造绑定指定作用域的 ctx：每个注册动词的 Disposer 立即托管给 scope。 */
  private createContext(scope: EffectScope, owner: string): PluginContext {
    return {
      logger: this.logger,
      service: (key, factory, opts) =>
        scope.add(this.services.register(key, factory as never, opts, owner), `service(${key})`),
      defineMeridian: (name, slots) =>
        scope.add(this.meridians.define(name, slots, owner), `defineMeridian(${name})`),
      segment: (meridian, slot, impl) =>
        scope.add(this.meridians.segment(meridian, slot, impl, owner), `segment(${meridian}.${slot})`),
      replaceSegment: (meridian, slot, impl) =>
        scope.add(this.meridians.replaceSegment(meridian, slot, impl, owner), `replaceSegment(${meridian}.${slot})`),
      on: (meridian, point, { kind }, handler) =>
        scope.add(this.meridians.on(meridian, point, kind, handler, owner), `on(${meridian}.${point})`),
      runMeridian: (meridian, qi) => this.runMeridian(meridian, qi),
      emit: (event, payload) => this.events.emit(event, payload),
      subscribe: (event, handler) =>
        scope.add(this.events.subscribe(event, handler), `subscribe(${String(event)})`),
    };
  }
}
