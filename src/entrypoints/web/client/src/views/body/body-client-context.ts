/**
 * BodyClient 注入缝（v2.1-L1 人体库页）。
 * 与 FilesClientContext 同纪律：传输客户端在 main.tsx 组装一次，经 context 下发，
 * 测试注假 fetchImpl 的真实实例即可，组件不出现模块级单例。
 */
import { createContext, useContext } from "react";
import type { BodyClient } from "../../../lib/body-client.js";

export const BodyClientContext = createContext<BodyClient | null>(null);

export function useBodyClient(): BodyClient {
  const client = useContext(BodyClientContext);
  if (!client) {
    throw new Error("BodyClient 未注入：请在 BodyClientContext.Provider 内渲染人体库页");
  }
  return client;
}
