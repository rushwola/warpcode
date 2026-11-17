/**
 * store 注入缝：组件树经 context 拿同一个 ClientStore 单例。
 * 单独成文件是为了让组件只依赖 React.createContext 的类型面，测试可注假 store。
 */
import { createContext, useContext } from "react";
import type { ClientStore } from "./lib/store.js";

export const StoreContext = createContext<ClientStore | null>(null);

/** 取不到 store 说明渲染根没包 Provider，属于编程错误，loud fail 不静默降级。 */
export function useStore(): ClientStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error("ClientStore 未注入：请在 StoreContext.Provider 内渲染");
  return store;
}
