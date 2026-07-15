/**
 * 类型安全的 EventEmitter 包装。
 *
 * 基于 Node 原生 EventEmitter，提供泛型事件 map 让 on/emit 完全类型安全：
 * - on(event, listener) 要求 listener 参数类型与事件声明匹配
 * - emit(event, ...args) 要求参数数量和类型与事件声明匹配
 * - on() 返回取消订阅函数，方便组件卸载时清理
 *
 * 不引入第三方库，Node 自带 EventEmitter 足够使用。
 */

import { EventEmitter } from "node:events";

/**
 * 类型安全的事件发射器。
 *
 * Events 是一个 `{ eventName: [arg1, arg2, ...] }` 形式的 map，
 * 每个 key 对应事件名，value 是 listener 参数的元组类型。
 */
export class TypedEventEmitter<Events extends Record<string, unknown[]>> {
  private emitter = new EventEmitter();

  /**
   * 订阅事件。
   *
   * @returns 取消订阅函数，调用后移除该 listener
   */
  on<E extends keyof Events>(
    event: E,
    listener: (...args: Events[E]) => void,
  ): () => void {
    this.emitter.on(event as string, listener as (...args: unknown[]) => void);
    return () => {
      this.emitter.off(event as string, listener as (...args: unknown[]) => void);
    };
  }

  /**
   * 订阅事件一次，触发后自动取消。
   */
  once<E extends keyof Events>(
    event: E,
    listener: (...args: Events[E]) => void,
  ): () => void {
    this.emitter.once(event as string, listener as (...args: unknown[]) => void);
    return () => {
      this.emitter.off(event as string, listener as (...args: unknown[]) => void);
    };
  }

  /**
   * 触发事件（runtime 内部使用，外部 UI 不应该调用）。
   */
  emit<E extends keyof Events>(event: E, ...args: Events[E]): void {
    this.emitter.emit(event as string, ...args);
  }

  /**
   * 移除所有监听器（关闭时调用）。
   */
  removeAllListeners(): void {
    this.emitter.removeAllListeners();
  }

  /**
   * 获取某个事件的监听器数量（调试用）。
   */
  listenerCount<E extends keyof Events>(event: E): number {
    return this.emitter.listenerCount(event as string);
  }
}
