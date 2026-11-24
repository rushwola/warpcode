/**
 * useSyncExternalStore 适配（β2 M3）。
 *
 * React 19 严格模式下 effect 会双调用，外部 store 的订阅/取消必须幂等对称——
 * ClientStore.subscribe 返回的 Disposer 天然满足。选择器统一做引用稳定：
 * 组件按需切片，state 未变时 getSnapshot 返回同引用，不产生多余重渲染。
 */
import { useSyncExternalStore } from "react";
import type { ClientStore } from "./store.js";
import type { ClientState, ViewState } from "./state.js";

const VIEW_STORAGE_KEY = "warpcode-web-view";

/** 订阅整棵 state；细粒度切片请用 useClientSelector。 */
export function useClientState(store: ClientStore): ClientState {
  return useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getState(),
  );
}

/** 选择器订阅：selector 必须返回不可变引用（reducer 已保证），不要在里面构造新对象。 */
export function useClientSelector<T>(
  store: ClientStore,
  selector: (state: ClientState) => T,
): T {
  return useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => selector(store.getState()),
  );
}

/**
 * 视图三态的 localStorage 持久化（spec §8.1：刷新保持，纯客户端状态不进服务端）。
 * 读失败/坏 JSON 一律回退默认值，localStorage 不可用（隐私模式）时静默降级。
 */
export function loadStoredView(): ViewState | undefined {
  try {
    const raw = localStorage.getItem(VIEW_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<ViewState>;
    // 只接受枚举字面量，拒绝任何外部注入的形状。
    const rail = parsed.rail === "rail" ? "rail" : parsed.rail === "expanded" ? "expanded" : undefined;
    const main =
      parsed.main === "body" ||
      parsed.main === "assembly" ||
      parsed.main === "studio" ||
      parsed.main === "canvas" ||
      parsed.main === "chat"
        ? parsed.main
        : undefined;
    const drawer =
      parsed.drawer === "closed" ||
      parsed.drawer === "events" ||
      parsed.drawer === "timeline" ||
      parsed.drawer === "plugins"
        ? parsed.drawer
        : undefined;
    return rail || main || drawer
      ? {
          rail: rail ?? "expanded",
          main: main ?? "chat",
          drawer: drawer ?? "closed",
        }
      : undefined;
  } catch {
    return undefined;
  }
}

/** 写回视图状态；与 loadStoredView 配对，失败静默（持久化是增强不是硬依赖）。 */
export function persistView(view: ViewState): void {
  try {
    localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify(view));
  } catch {
    // 隐私模式/配额满：本次会话内状态仍然正确，只是刷新不保持。
  }
}
