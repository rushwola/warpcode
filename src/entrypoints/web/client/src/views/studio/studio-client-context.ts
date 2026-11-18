/**
 * PluginFilesClient 注入缝（β3 工作室）。
 *
 * 与 StoreContext 同纪律：传输客户端在 main.tsx 组装一次，经 context 下发整棵
 * 工作室子树；测试注假 fetchImpl 的真实实例或手工桩即可，组件不出现模块级单例。
 * 取不到说明渲染根缺 Provider，属于编程错误，loud fail 不静默降级。
 */
import { createContext, useContext } from "react";
import type { PluginFilesClient } from "../../../lib/plugin-files-client.js";

export const FilesClientContext = createContext<PluginFilesClient | null>(null);

export function useFilesClient(): PluginFilesClient {
  const client = useContext(FilesClientContext);
  if (!client) {
    throw new Error("PluginFilesClient 未注入：请在 FilesClientContext.Provider 内渲染工作室");
  }
  return client;
}
