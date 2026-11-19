/**
 * v2 经络内核 α1 公共出口。
 * 入口层与 α2 base 插件只允许从这里导入内核能力。
 */
import { Kernel } from "./kernel.js";

export { Kernel } from "./kernel.js";
export { TypedEventBus, META_EVENT, ERROR_EVENT } from "./event-bus.js";
export type { KernelEventBus } from "./event-bus.js";
export { EffectScope } from "./scope.js";
export type { EffectSnapshot } from "./scope.js";
export { ServiceRegistry } from "./service-registry.js";
export type { RegistryHooks, ServiceRecord, ServiceSnapshot, ServiceState } from "./service-registry.js";
export { MeridianRegistry, compose, enterDepth, leaveDepth, MAX_MERIDIAN_DEPTH, MAX_RECURSION_DEPTH } from "./meridian.js";
export type { ChainStep, ComposeHooks, MeridianSnapshot, Needle } from "./meridian.js";
export { runBody } from "./body-engine.js";
export type { BodyEngineSpec, BodyRunOutcome, BodyRunStatus } from "./body-engine.js";
export { AcupointNotFoundError, CycleDependencyError, MeridianAbortError, MeridianNotFoundError, NestingDepthError, PluginMountError, ServiceNotFoundError } from "./errors.js";
export { DEPTH_SAVE_STACK, LOCATOR_SNAPSHOT, MERIDIAN_DEPTH, MERIDIAN_RECURSION, ROOT_MERIDIAN } from "./types.js";
export type {
  AssemblyHandle, Awaitable, Disposer, FlightRef, Kernel as KernelContract, KernelEvents,
  KernelLogger, MountedInfo, NeedleHandler, NeedleKind, Plugin, PluginContext, Qi, SegmentHandler,
  ServiceFactory, ServiceLocator, ServiceOptions, TurnState,
} from "./types.js";

/** 内核工厂：α1 无配置项，一切业务由 mount 进来的插件提供。 */
export function createKernel(): Kernel {
  return new Kernel();
}
