import type { Disposer } from "./types.js";

/** 诊断快照条目：观控脏腑（β2）据此展示每个作用域挂了哪些资源。 */
export interface EffectSnapshot {
  /** 注册时给的标签（如 segment(m1.s1)），未给则 undefined。 */
  label?: string;
  /** disposer 是否已经回填（α1 注册都同步回填，字段留给未来异步注册原语）。 */
  settled: boolean;
}

interface EffectSlot {
  label?: string;
  disposer?: Disposer;
}

/**
 * 作用域：兜住一次插件 setup 里的所有注册，使其可逆（jingluo §4.1②）。
 * 参照 Cordis fiber.effect 的实战教训：
 * - 逆序撤销：后注册先撤——针引用脏腑，先拔针再拆脏；
 * - 失败不阻断：单个 disposer 抛错只收集，后续撤销继续，最终 AggregateError reject；
 *   每笔错误同时经 onError 发 kernel:error，事件流与 reject 两条路都不丢；
 * - 幂等：dispose 缓存同一 Promise，重复调用同结果；
 * - 销毁后拒绝新注册，避免资源泄漏进已不存在的作用域。
 */
export class EffectScope {
  private readonly slots: EffectSlot[] = [];
  private teardown: Promise<void> | undefined;
  private _disposed = false;

  constructor(private readonly onError?: (error: unknown) => void) {}

  get disposed(): boolean {
    return this._disposed;
  }

  /** 注册一笔（或 iterable 形式的多笔）可撤销资源，逐笔立即入列。 */
  add(input: Disposer | Iterable<Disposer>, label?: string): void {
    if (this._disposed) throw new Error("EffectScope 已销毁，不能再注册资源");
    if (typeof input === "function") {
      this.slots.push({ label, disposer: input });
      return;
    }
    for (const disposer of input) this.slots.push({ label, disposer });
  }

  /** 只读诊断列表，顺序即注册顺序。 */
  effects(): EffectSnapshot[] {
    return this.slots.map((slot) => ({ label: slot.label, settled: typeof slot.disposer === "function" }));
  }

  /** 逆序撤销全部注册；重复调用返回同一个 Promise（幂等）。 */
  dispose(): Promise<void> {
    if (this.teardown) return this.teardown;
    this._disposed = true;
    this.teardown = this.runTeardown();
    return this.teardown;
  }

  private async runTeardown(): Promise<void> {
    const errors: unknown[] = [];
    for (let i = this.slots.length - 1; i >= 0; i--) {
      const disposer = this.slots[i].disposer;
      if (!disposer) continue;
      try {
        await disposer();
      } catch (error) {
        // 单个失败不阻断后续撤销；先上报事件流，最后统一 reject。
        this.onError?.(error);
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "EffectScope teardown 失败");
  }
}
