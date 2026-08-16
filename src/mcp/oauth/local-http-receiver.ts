/**
 * 本机 loopback HTTP 回调接收器（CLI/无头环境默认实现）。
 *
 * 在 127.0.0.1 上起一个一次性的临时 HTTP server，监听回调：
 *   GET /callback?code=<code>&state=<state>
 * - 端口从动态范围里选一个可用的（RFC 8252：loopback 回调用临时端口）；
 * - 只接受 state 与本次 expectedState 一致的请求（防 CSRF / 别的进程的回调串扰）；
 * - 收到合法回调后给浏览器返回一个"授权完成，可以关闭此页"的页面，然后 close()。
 *
 * 安全要点：只绑定 127.0.0.1（不监听 0.0.0.0），用完立刻关，不长期驻留。
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { McpError } from "../errors.js";
import type { CallbackListener, OAuthCallbackReceiver } from "./callback-receiver.js";

/** 各平台的动态/私有端口候选范围（按 MCP 授权最佳实践）。 */
function portRanges(): Array<[number, number]> {
  // Windows 上 49152–65535 常被系统占满，用较低的一段。
  if (process.platform === "win32") return [[39152, 49151]];
  return [[49152, 65535]];
}
/** 所有候选都失败时的固定兜底端口（MCP 约定）。 */
const FALLBACK_PORT = 3118;
const CALLBACK_PATH = "/callback";

export class LocalHttpCallbackReceiver implements OAuthCallbackReceiver {
  async start(expectedState: string): Promise<CallbackListener> {
    const { server, port } = await listenOnAvailablePort();
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;

    // 用一个 promise 桥接 HTTP 请求 → waitForCode 的 await。
    let resolveCode!: (value: { code: string; state: string }) => void;
    let rejectCode!: (reason: unknown) => void;
    const codePromise = new Promise<{ code: string; state: string }>((resolve, reject) => {
      resolveCode = resolve;
      rejectCode = reject;
    });

    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };

    server.on("request", (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
        if (url.pathname !== CALLBACK_PATH) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const error = url.searchParams.get("error");

        if (error) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderPage(`Authorization failed: ${escapeHtml(error)}`, false));
          finish(() => rejectCode(new McpError(`OAuth authorization failed: ${error}`, "auth")));
          return;
        }
        if (!code || state !== expectedState) {
          // state 不匹配：可能是别的授权流程的回调或攻击，忽略（不 resolve，继续等）。
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderPage("Invalid or mismatched state parameter.", false));
          return;
        }

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderPage("Authorization complete. You can close this tab and return to Warpcode.", true));
        finish(() => resolveCode({ code, state }));
      } catch (err) {
        finish(() => rejectCode(err));
      }
    });

    let closed = false;
    const listener: CallbackListener = {
      redirectUri,
      waitForCode(signal?: AbortSignal): Promise<{ code: string; state: string }> {
        if (signal?.aborted) {
          return Promise.reject(new McpError("OAuth authorization was cancelled.", "cancelled"));
        }
        if (signal) {
          signal.addEventListener(
            "abort",
            () => finish(() => rejectCode(new McpError("OAuth authorization was cancelled.", "cancelled"))),
            { once: true },
          );
        }
        return codePromise;
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
    return listener;
  }
}

/** 在候选端口范围里找一个能绑定的端口；都失败则用 FALLBACK_PORT。 */
function listenOnAvailablePort(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const tryPorts: number[] = [];
    for (const [lo, hi] of portRanges()) {
      // 随机洗牌该范围内的端口，避免多实例时总是撞同一个。
      const ports: number[] = [];
      for (let p = lo; p <= hi; p++) ports.push(p);
      for (let i = ports.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ports[i], ports[j]] = [ports[j], ports[i]];
      }
      tryPorts.push(...ports);
    }
    tryPorts.push(FALLBACK_PORT);

    const tryNext = (index: number): void => {
      if (index >= tryPorts.length) {
        reject(new McpError("Could not bind a local port for the OAuth callback receiver.", "auth"));
        return;
      }
      const port = tryPorts[index];
      const server = createServer();
      server.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE" || err.code === "EACCES") {
          tryNext(index + 1);
        } else {
          reject(err);
        }
      });
      server.listen(port, "127.0.0.1", () => {
        const address = server.address() as AddressInfo;
        resolve({ server, port: address.port });
      });
    };
    tryNext(0);
  });
}

function renderPage(message: string, ok: boolean): string {
  const color = ok ? "#1a7f37" : "#cf222e";
  return `<!doctype html><html><head><meta charset="utf-8"><title>Warpcode OAuth</title></head>` +
    `<body style="font-family:system-ui,sans-serif;padding:2rem;">` +
    `<h2 style="color:${color}">${message}</h2></body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}
