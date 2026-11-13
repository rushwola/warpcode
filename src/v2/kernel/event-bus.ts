import type { Disposer, KernelEvents } from "./types.js";

/** 元事件名：每次公开派发都经唯一 chokepoint 发一条，供 β2 观控环形缓冲使用。 */
export const META_EVENT = "kernel:event:dispatched";
/** 内部错误收口事件名。 */
export const ERROR_EVENT = "kernel:error";

type Handler = (payload: unknown) => unknown;

/**
 * 类型化事件总线：fire-and-forget 投影通道（jingluo §4.1）。
 * 刻意不用 Node EventEmitter——v1 TypedEventEmitter 无订阅者异常隔离，而总线铁律是
 * "观测在流外，不能影响 turn"：订阅者同步抛错/rejected promise 一律转 kernel:error，
 * 绝不回抛发射方。只支持 emit：Cordis 的 parallel/serial/bail/waterfall 在本架构里
 * 全部归经络穴道针的洋葱语义，总线再做拦截就是第二套机制。
 */
export class TypedEventBus<TEvents extends Record<string, unknown>> {
  private readonly handlers = new Map<keyof TEvents, Set<Handler>>();
  /** 元事件重入标志：true 时跳过 chokepoint，阻断无限递归。 */
  private metaGuard = false;
  /** 错误通道重入标志：kernel:error 订阅者再失败时降级 console.error。 */
  private errorGuard = false;

  /** 订阅事件；返回的 Disposer 幂等，重复调用不报错。 */
  subscribe<K extends keyof TEvents>(event: K, handler: (payload: TEvents[K]) => void): Disposer {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    const wrapped = handler as Handler;
    set.add(wrapped);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      set!.delete(wrapped);
      if (set!.size === 0) this.handlers.delete(event);
    };
  }

  /** 发射事件；不 await 订阅者，任何订阅者失败都被隔离。 */
  emit<K extends keyof TEvents>(event: K, payload: TEvents[K]): void {
    // 元事件走内部 deliver 直发、不经 emit，因此派发它本身不会递归触发自身。
    if (!this.metaGuard) {
      this.metaGuard = true;
      try {
        this.deliver(META_EVENT, { event: event as string, payload });
      } finally {
        this.metaGuard = false;
      }
    }
    this.deliver(event as string, payload);
  }

  /** 唯一实际遍历订阅者的入口；快照遍历，handler 内 subscribe/退订不改本次遍历。 */
  private deliver(event: string, payload: unknown): void {
    const set = this.handlers.get(event as keyof TEvents);
    if (!set || set.size === 0) return;
    for (const handler of [...set]) {
      try {
        const result = handler(payload);
        if (result instanceof Promise) result.catch((e) => this.reportError(e, `event:${event}`));
      } catch (e) {
        this.reportError(e, `event:${event}`);
      }
    }
  }

  /** 订阅者失败的唯一收口；errorGuard 防 kernel:error 订阅者自身失败时递归。 */
  private reportError(error: unknown, context: string): void {
    if (this.errorGuard) {
      // 事件系统自举期失败的最后出口，此时不能再依赖事件通道本身。
      console.error("[kernel] kernel:error 通道异常，降级直报：", error);
      return;
    }
    this.errorGuard = true;
    try {
      this.deliver(ERROR_EVENT, { error, context });
    } finally {
      this.errorGuard = false;
    }
  }
}

/** 内核实际使用的总线实例类型，供 Kernel 等模块引用。 */
export type KernelEventBus = TypedEventBus<KernelEvents>;
