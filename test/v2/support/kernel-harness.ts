/**
 * v2 测试共享支架。
 *
 * core-zang 的 config 脏腑依赖宿主的 `projection` 机制脏腑，而它由 loader 在正式
 * 装配时注册。单元/场景测试里用这个最小宿主插件挂一个真实的投影总线，避免每个测试
 * 重复样板。silentLogger 供直接调用 ServiceFactory 的测试使用。
 */
import { Kernel, TypedEventBus } from "../../../src/v2/kernel/index.js";
import type {
  KernelLogger,
  Plugin,
  ServiceFactory,
  ServiceLocator,
} from "../../../src/v2/kernel/index.js";
import type {
  ProjectionBus,
  ProjectionEvents,
} from "../../../src/v2/contract/events.js";

/** 不产生噪声的 logger，工厂单测里充当 c.logger。 */
export const silentLogger: KernelLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export interface KernelHarness {
  kernel: Kernel;
  projection: ProjectionBus;
  /** 宿主插件；测试结束可 unmount 以触发脏腑 dispose（清定时器等）。 */
  host: Plugin;
}

/**
 * 直接调用 ServiceFactory 的入参构造器。
 * zang 传脏腑名→实例的映射，测试只给当前工厂真正读取的依赖即可。
 */
export function factoryC(zang: Record<string, unknown> = {}): {
  zang: ServiceLocator;
  logger: KernelLogger;
} {
  const locator = {
    try: (key: string) => zang[key],
    ...zang,
  } as unknown as ServiceLocator;
  return { zang: locator, logger: silentLogger };
}

/**
 * 同步实例化一个 ServiceFactory 并把 Awaitable<T> 收窄为 T。
 *
 * 内核契约允许脏腑工厂异步（ServiceFactory 返回 Awaitable<T>），但 v2 自带脏腑
 * 全部是同步工厂；单测直接调工厂时经本助手构造，省掉每个调用点的 as 断言。
 * 若未来出现真异步工厂，这里改成 await 并把助手升级为 async 即可，调用点形态不变。
 */
export function construct<T>(factory: ServiceFactory<T>, zang: Record<string, unknown> = {}): T {
  return factory(factoryC(zang)) as T;
}

/** 造一个已挂载 projection 机制脏腑的内核。 */
export async function makeKernelHarness(): Promise<KernelHarness> {
  const kernel = new Kernel();
  const projection = new TypedEventBus<ProjectionEvents>();
  const host = kernel.createPlugin("test-host-projection", (ctx) => {
    // 工厂直接返回同一个总线实例（非懒构造也无妨，α1 支持同步工厂）。
    ctx.service("projection", () => projection);
  });
  await kernel.mount(host);
  return { kernel, projection, host };
}
