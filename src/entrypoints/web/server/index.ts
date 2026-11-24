/**
 * loopback web server 生命周期（β2 第二载体的宿主）。
 *
 * 组合三个纯部件：http-routes（指令/静态）、ws-hub（事件下行）、static（client/dist）。
 * 安全绑定面只有 127.0.0.1——绝不 0.0.0.0，IPv6 形态 [::1] 保留在 Host 白名单里做
 * 纵深防御但本进程只监听 IPv4 loopback（Node 客户端连 localhost 失败会自动回退 IPv4）。
 *
 * 关闭顺序（spec §6.6）：先停 HTTP/WS（关新连接、掐存活 socket），再由调用方
 * runtime.dispose()——server 不拥有 runtime，只借用它的 carrier/门面。
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { V2Runtime } from "../../../v2/runtime/index.js";
import { createRequestListener } from "./http-routes.js";
import { createWsHub, type WsHub } from "./ws-hub.js";

/** 默认 loopback 端口（spec §6.6）；占用时报错提示 --port，不做自动扫描。 */
export const DEFAULT_WEB_PORT = 4317;

export interface WebServerHandle {
  /** 实际监听端口（--port 0 时是系统分配值）。 */
  port: number;
  /** 可直接打开的 loopback URL。 */
  url: string;
  /** 存活 WS 连接数（测试与健康观测用）。 */
  connectionCount(): number;
  /** 停 server 与全部 WS；runtime 的关闭由调用方负责。 */
  close(): Promise<void>;
}

export interface CreateWebServerOptions {
  runtime: V2Runtime;
  /** 缺省 4317；0 表示由系统分配临时端口（测试专用）。 */
  port?: number;
  /** _hello 帧展示的工作区绝对路径；缺省取 process.cwd()。 */
  workspace?: string;
}

export function createWebServer(options: CreateWebServerOptions): Promise<WebServerHandle> {
  const requestedPort = options.port ?? DEFAULT_WEB_PORT;
  const workspace = options.workspace ?? process.cwd();

  const server: Server = createServer();

  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      if (error.code === "EADDRINUSE") {
        reject(
          new Error(
            `端口 ${requestedPort} 已被占用；可用 --port 指定其他端口（测试可用 --port 0 走临时端口）`,
          ),
        );
        return;
      }
      reject(error);
    };
    server.once("error", onError);
    // 关键顺序：先 listen 拿到真实端口，再装 hub 与请求监听器。--port 0 时请求值是 0、
    // 实际端口由系统分配，而 Host/Origin 围栏按构造时传入的端口做白名单，提前装会让
    // 所有请求都以"端口不符"被 403。listen 与挂监听之间的连接由 HTTP parser 暂存，无丢单。
    server.listen(requestedPort, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const address = server.address() as AddressInfo;
      const port = address.port;
      const hub: WsHub = createWsHub({ server, runtime: options.runtime, port, workspace });
      // β3：文件面门面与 carrier 同源（同一个 runtime 快照），七路由在请求监听器内分派。
      server.on(
        "request",
        createRequestListener({
          carrier: options.runtime.carrier,
          port,
          pluginWorkspace: options.runtime.pluginWorkspace,
          bodyLibrary: options.runtime.bodyLibrary,
        }),
      );
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        connectionCount: () => hub.connectionCount(),
        async close() {
          // 先关 hub（退订总线、关 WS），再停 HTTP：拒绝新连接并掐掉存活 keep-alive。
          await hub.close();
          await new Promise<void>((done) => server.close(() => done()));
          // Node 18.2+：主动关闭空闲（含 keep-alive）连接，否则 vitest 进程悬挂。
          server.closeAllConnections?.();
        },
      });
    });
  });
}
