import { CycleDependencyError, ServiceNotFoundError } from "./errors.js";
import { LOCATOR_SNAPSHOT } from "./types.js";
import type {
  Awaitable,
  Disposer,
  FlightRef,
  KernelLogger,
  ServiceFactory,
  ServiceLocator,
  ServiceOptions,
} from "./types.js";

export type ServiceState = "registered" | "active" | "replacing" | "disposed";

/** 一个脏腑 key 的一条注册记录；同名替换会产生新 record，旧 record 进入退役流程。 */
export interface ServiceRecord {
  key: string;
  ownerPlugin: string;
  factory: ServiceFactory<unknown>;
  inject: string[];
  dispose?: (instance: unknown) => Awaitable<void>;
  instance?: unknown;
  /** 构造去重：并发 resolve 同一 record 共享同一个 Promise，失败后重置允许重试。 */
  constructing?: Promise<unknown>;
  state: ServiceState;
  /** 生效时的注册表版本号（诊断用）。 */
  generation: number;
  /** 在飞引用集合：flight 与 turn 句柄都是 FlightRef，集合排空后旧版本才允许 dispose。 */
  dependents: Set<FlightRef>;
  /** 退役挂起时的一次性 resolver（手动 deferred；内核禁用 Promise.withResolvers）。 */
  release?: () => void;
  /** retire memoize：同一 record 的多次退役请求共享同一个 Promise。 */
  retirePromise?: Promise<void>;
}

/** 装配快照：版本号 + 当前活表的浅拷贝，capture 后与活表不再共享可变结构。 */
export interface ServiceSnapshot {
  version: number;
  records: Map<string, ServiceRecord>;
}

/** registry 对内核的最小依赖面；收 emit 函数而非总线类型，避免 registry → bus 的类型环。 */
export interface RegistryHooks {
  emit(event: string, payload: unknown): void;
  logger: KernelLogger;
}

/**
 * 服务注册表（脏腑图）。
 *
 * 同步/异步分工（重要不变量）：
 * - 构造是异步的（factory 可 await），统一入口 resolveIn；inject 声明的依赖在 factory
 *   执行前递归构造完毕，所以 factory 内经 c.zang 读依赖是同步命中已构造实例；
 * - locator（qi.zang）属性读取是同步的，只返回已构造实例，从未构造即 loud fail——
 *   运行期需要的脏腑应由驱动在 turn 前预热，或在 factory 的 inject 里声明；
 * - locator.try(key) 只读不构造，缺失返回 undefined，专供能力开关型脏腑。
 */
export class ServiceRegistry {
  private version = 0;
  private readonly current = new Map<string, ServiceRecord>();
  /** 已离开活表但尚未完成 dispose 的旧 record，仍可能被快照/dependents 引用。 */
  private readonly tombstones = new Set<ServiceRecord>();

  constructor(private readonly hooks: RegistryHooks) {}

  /** 注册脏腑；同名同属主 = 替换，同名异属主直接抛错（属主约定，jingluo §8.1）。 */
  register(
    key: string,
    factory: ServiceFactory<unknown>,
    opts: ServiceOptions | undefined,
    owner: string,
  ): Disposer {
    const existing = this.current.get(key);
    if (existing && existing.ownerPlugin !== owner) {
      throw new Error(`脏腑 "${key}" 已被插件 "${existing.ownerPlugin}" 注册，属主不同不能替换`);
    }
    if (existing) {
      existing.state = "replacing";
      // 不 await：新注册不能被旧实例的在飞引用拖住；旧实例经 retirePromise 自行走完退役。
      void this.retire(existing);
      this.hooks.emit("service:replaced", { key, plugin: owner });
    }
    const record: ServiceRecord = {
      key,
      ownerPlugin: owner,
      factory,
      inject: opts?.inject ?? [],
      dispose: opts?.dispose,
      state: "registered",
      generation: this.version + 1,
      dependents: new Set(),
    };
    this.current.set(key, record);
    this.version++;
    this.hooks.emit("service:registered", { key, plugin: owner });

    let called = false;
    return () => {
      if (called) return;
      called = true;
      // 返回 Promise 供 EffectScope await：在飞引用排空后 dispose 才真正完成。
      return this.retire(record);
    };
  }

  /** 抓取当前装配快照（浅拷贝活表）；热替换只改活表，永远回写不到已产出的快照。 */
  capture(): ServiceSnapshot {
    return { version: this.version, records: new Map(this.current) };
  }

  /**
   * 枚举活表中的全部脏腑 key（α3 新增：工具注册表脏腑据此扫描 `tool:` 前缀的工具服务）。
   * - 只看 current 活表：tombstones 里等待 dispose 的旧 record 天然不可见，枚举不泄露退役实例；
   * - 每次返回新数组，调用方的 sort/mutate/splice 永远写不回内核状态；
   * - 不触发任何懒构造：枚举的是注册名空间，与实例是否 active 无关。
   */
  keys(): string[] {
    return [...this.current.keys()];
  }

  /** flight / 句柄进入：对快照内全部 record 登记引用。 */
  retain(snap: ServiceSnapshot, ref: FlightRef): void {
    for (const record of snap.records.values()) record.dependents.add(ref);
  }

  /** flight / 句柄释放：移除引用，若因此排空某退役 record 的集合则唤醒其 dispose。 */
  release(snap: ServiceSnapshot, ref: FlightRef): void {
    for (const record of snap.records.values()) {
      if (!record.dependents.delete(ref)) continue;
      if (record.state === "replacing" && record.dependents.size === 0 && record.release) {
        const wake = record.release;
        record.release = undefined;
        wake();
      }
    }
  }

  /** 严格异步解析：缺失抛 ServiceNotFoundError，factory 错误原样透传。 */
  async resolveIn(snap: ServiceSnapshot, key: string): Promise<unknown> {
    const record = snap.records.get(key);
    if (!record) throw new ServiceNotFoundError(key);
    if (record.state === "active") return record.instance;
    if (record.constructing) return record.constructing;
    return this.ensure(record, snap, new Set(), new Set(), []);
  }

  /** 可选同步读取：不触发构造，未注册/未激活返回 undefined。 */
  tryResolveIn(snap: ServiceSnapshot, key: string): unknown | undefined {
    const record = snap.records.get(key);
    return record && record.state === "active" ? record.instance : undefined;
  }

  /** 读取 locator 绑定的服务快照；非本内核生产的 locator 返回 undefined。 */
  locatorSnapshot(locator: ServiceLocator): ServiceSnapshot | undefined {
    return (locator as unknown as Record<symbol, unknown>)[LOCATOR_SNAPSHOT] as
      | ServiceSnapshot
      | undefined;
  }

  /** 生产绑定快照的 locator Proxy；symbol/try/严格 key 三分支。 */
  createLocator(snap: ServiceSnapshot): ServiceLocator {
    const registry = this;
    return new Proxy({} as ServiceLocator, {
      get(_target, prop) {
        if (prop === LOCATOR_SNAPSHOT) return snap;
        if (prop === "try") return (key: string) => registry.tryResolveIn(snap, key);
        if (typeof prop !== "string") return undefined;
        const record = snap.records.get(prop);
        if (!record) throw new ServiceNotFoundError(prop);
        // replacing 的旧 record 仍被本快照 retain、实例有效，必须继续可读：
        // 快照的 turn 安全承诺是"旧版本可一直读到 flight/句柄释放"，状态翻转不等于实例失效。
        // 只有从未构造（instance === undefined）才 loud fail，引导驱动先走 preheat/inject。
        if (record.instance === undefined) {
          throw new Error(
            `脏腑 "${prop}" 尚未构造：运行期同步读取前需先经 resolveIn 预热，或在 inject 中声明依赖`,
          );
        }
        return record.instance;
      },
    });
  }

  /**
   * 三色 DFS 构造：gray=当前 DFS 栈（遇灰即环），black=本次解析已构造。
   * 后序保证依赖先于依赖者构造；路径随递归携带，环报错能给出完整 key 序列。
   */
  private async ensure(
    record: ServiceRecord,
    snap: ServiceSnapshot,
    gray: Set<string>,
    black: Set<string>,
    path: string[],
  ): Promise<unknown> {
    if (black.has(record.key)) return record.instance;
    if (gray.has(record.key)) throw new CycleDependencyError([...path, record.key]);
    gray.add(record.key);
    for (const depKey of record.inject) {
      const dep = snap.records.get(depKey);
      if (!dep) throw new ServiceNotFoundError(depKey);
      await this.ensure(dep, snap, gray, black, [...path, record.key]);
    }
    if (!record.constructing) {
      record.constructing = this.build(record, snap).catch((error) => {
        // 构造失败要允许后续重试：清掉 rejected Promise，record 留在 registered 态。
        record.constructing = undefined;
        throw error;
      });
    }
    const instance = await record.constructing;
    gray.delete(record.key);
    black.add(record.key);
    return instance;
  }

  /** 执行 factory；构造期 locator 绑定同一快照，依赖读取不会跨热替换版本。 */
  private async build(record: ServiceRecord, snap: ServiceSnapshot): Promise<unknown> {
    const instance = await record.factory({
      zang: this.createLocator(snap),
      logger: this.hooks.logger,
    });
    record.instance = instance;
    record.state = "active";
    return instance;
  }

  /** 退役入口，memoize：重复调用（替换 + 手动卸载）共享同一流程。 */
  private retire(record: ServiceRecord): Promise<void> {
    if (record.retirePromise) return record.retirePromise;
    record.retirePromise = this.runRetire(record);
    return record.retirePromise;
  }

  private async runRetire(record: ServiceRecord): Promise<void> {
    record.state = "replacing";
    // 反向依赖逆序：同样在退役中的、inject 了本 key 的旧 record 必须先销毁。
    for (const other of [...this.tombstones]) {
      if (other !== record && other.state !== "disposed" && other.inject.includes(record.key)) {
        await this.retire(other);
      }
    }
    if (this.current.get(record.key) === record) {
      this.current.delete(record.key);
      this.version++;
    }
    this.tombstones.add(record);

    // turn 安全核心：有在飞引用就挂起，最后一个 dependent 释放时由 release() 唤醒。
    await new Promise<void>((resolve) => {
      if (record.dependents.size === 0) resolve();
      else record.release = resolve;
    });

    if (record.instance !== undefined && record.dispose) {
      await record.dispose(record.instance); // 从未被构造的 record 没有实例可销
    }
    record.state = "disposed";
    this.tombstones.delete(record);
    this.hooks.emit("service:disposed", { key: record.key });
  }
}
