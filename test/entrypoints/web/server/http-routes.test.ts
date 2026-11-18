/**
 * HTTP 路由测试（β2 M2a）。
 *
 * 两层覆盖：
 * 1. 纯函数层——isAllowedHost/isAllowedOrigin 围栏逐格、validateCommand 白名单；
 * 2. 协议层——node:http 真 server（端口 0）挂 createRequestListener，carrier 与
 *    staticServer 都是可控替身，断言状态码映射与错误体形状。Host 围栏的集成
 *    用例必须走原始 http.request：fetch 禁止脚本改 Host 头。
 */
import { describe, expect, it, vi } from "vitest";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  createRequestListener,
  isAllowedHost,
  isAllowedOrigin,
  validateCommand,
} from "../../../../src/entrypoints/web/server/http-routes.js";
import type { StaticServer } from "../../../../src/entrypoints/web/server/static.js";
import type { Carrier, RuntimeCommand } from "../../../../src/v2/runtime/index.js";

const PORT = 4317;

/** 最小 carrier 替身：send 行为按用例编排，on 只给空 Disposer。 */
function fakeCarrier(sendImpl?: (command: RuntimeCommand) => Promise<void>): Carrier {
  return {
    send: vi.fn(sendImpl ?? (async () => {})),
    on: () => () => {},
  } as unknown as Carrier;
}

interface RawResponse {
  status: number;
  headers: IncomingMessage["headers"];
  body: string;
}

/**
 * 原始 HTTP 请求：唯一能自定义 Host 头的路径（fetch 把 Host 列为禁改头）。
 * socketReset 容错：个别分支（未来若改回 destroy）允许连接级失败，由用例自行判读。
 */
function rawRequest(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        port,
        host: "127.0.0.1",
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** 起一个只挂请求监听器的裸 server（无 WS、无 runtime），用完即关。 */
async function startListenerServer(
  carrier: Carrier,
  staticServer?: StaticServer,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server: Server = createServer();
  // 先 listen 拿系统端口再挂监听器：Host 白名单按真实端口构造，写死 0 会全部误杀。
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  server.on("request", createRequestListener({ carrier, port, staticServer }));
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** 固定解析结果的静态面替身。 */
function fakeStatic(resolution: ReturnType<StaticServer["resolve"]>): StaticServer {
  return { distDir: "/fake/dist", resolve: () => resolution };
}

describe("v2 web Host/Origin 围栏纯函数", () => {
  it("Host 白名单只放行 loopback 三形态（大小写与空白归一）", () => {
    expect(isAllowedHost(`127.0.0.1:${PORT}`, PORT)).toBe(true);
    expect(isAllowedHost(`localhost:${PORT}`, PORT)).toBe(true);
    expect(isAllowedHost(`[::1]:${PORT}`, PORT)).toBe(true);
    expect(isAllowedHost(`  LOCALHOST:${PORT}  `, PORT)).toBe(true);
  });

  it("Host 拒绝恶意域名、错端口、缺省端口形态与空值", () => {
    expect(isAllowedHost("evil.example:4317", PORT)).toBe(false);
    expect(isAllowedHost("127.0.0.1:9999", PORT)).toBe(false);
    expect(isAllowedHost("127.0.0.1", PORT)).toBe(false);
    expect(isAllowedHost("localhost", PORT)).toBe(false);
    expect(isAllowedHost(undefined, PORT)).toBe(false);
  });

  it("Origin 无值放行（非浏览器客户端），同源三形态放行，恶意 Origin 拒绝", () => {
    expect(isAllowedOrigin(undefined, PORT)).toBe(true);
    expect(isAllowedOrigin(`http://127.0.0.1:${PORT}`, PORT)).toBe(true);
    expect(isAllowedOrigin(`http://localhost:${PORT}`, PORT)).toBe(true);
    expect(isAllowedOrigin(`http://[::1]:${PORT}`, PORT)).toBe(true);
    expect(isAllowedOrigin("http://evil.example:4317", PORT)).toBe(false);
    expect(isAllowedOrigin("not-a-url", PORT)).toBe(false);
  });
});

describe("v2 web validateCommand 白名单", () => {
  it("十三种合法指令全部窄化通过（含无字段指令与任意 value）", () => {
    const valid: unknown[] = [
      { kind: "sendUserMessage", text: "你好" },
      { kind: "abortTurn" },
      { kind: "respondPermission", requestId: "p1", response: "allow-once" },
      { kind: "pluginsList", requestId: "r1" },
      { kind: "pluginsReload", name: "diy" },
      // β3 生命周期四指令：与 runtime dispatch case 同提交，缺字段要在下面的矩阵里被拦。
      { kind: "pluginsMount", name: "diy" },
      { kind: "pluginsUnmount", name: "diy" },
      { kind: "pluginsBuild", requestId: "r5", name: "diy" },
      { kind: "configNamespaces", requestId: "r6" },
      { kind: "configGet", requestId: "r2", namespace: "observability" },
      { kind: "configSet", namespace: "observability", key: "ringSize", value: { nested: [1, 2] } },
      { kind: "debugQuery", requestId: "r3", query: "timeline" },
      { kind: "eventsReplay", requestId: "r4", afterSeq: 12 },
    ];
    for (const command of valid) {
      expect(() => validateCommand(command)).not.toThrow();
    }
  });

  it("β3 新指令缺必备字段同样按形状错误拦下", () => {
    expect(() => validateCommand({ kind: "pluginsMount" })).toThrow(/name 必须是 string/);
    expect(() => validateCommand({ kind: "pluginsBuild", requestId: "r" })).toThrow(
      /name 必须是 string/,
    );
    expect(() => validateCommand({ kind: "pluginsBuild", name: "diy" })).toThrow(
      /requestId 必须是 string/,
    );
    expect(() => validateCommand({ kind: "configNamespaces" })).toThrow(
      /requestId 必须是 string/,
    );
  });

  it("非对象/数组/null 直接 400 形状错误", () => {
    expect(() => validateCommand("sendUserMessage")).toThrow(/JSON 对象/);
    expect(() => validateCommand(null)).toThrow(/JSON 对象/);
    expect(() => validateCommand([1, 2])).toThrow(/JSON 对象/);
  });

  it("未知 kind、缺字段、错类型、枚举越界各自报错且消息带字段名", () => {
    expect(() => validateCommand({ kind: "rmRf" })).toThrow(/未知指令 kind/);
    expect(() => validateCommand({ kind: "sendUserMessage" })).toThrow(/text 必须是 string/);
    expect(() => validateCommand({ kind: "sendUserMessage", text: 1 })).toThrow(
      /text 必须是 string/,
    );
    expect(() =>
      validateCommand({ kind: "respondPermission", requestId: "p", response: "maybe" }),
    ).toThrow(/response 取值非法/);
    expect(() =>
      validateCommand({ kind: "debugQuery", requestId: "q", query: "secrets" }),
    ).toThrow(/query 取值非法/);
    expect(() =>
      validateCommand({ kind: "eventsReplay", requestId: "q", afterSeq: "1" }),
    ).toThrow(/afterSeq 必须是 number/);
  });

  it("debugQuery 可选 turnId 出现时必须是字符串", () => {
    expect(() =>
      validateCommand({ kind: "debugQuery", requestId: "q", query: "messages", turnId: 7 }),
    ).toThrow(/turnId 必须是字符串/);
    expect(() =>
      validateCommand({ kind: "debugQuery", requestId: "q", query: "messages", turnId: "t-1" }),
    ).not.toThrow();
  });
});

describe("v2 web HTTP 协议映射", () => {
  it("健康检查 200 且显式 no-store，不触达 carrier", async () => {
    const carrier = fakeCarrier();
    const harness = await startListenerServer(carrier);
    try {
      const res = await rawRequest(harness.port, { path: "/health" });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true });
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(carrier.send).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("Host 头不在白名单：一切路径先吃 403（DNS rebinding 围栏）", async () => {
    const carrier = fakeCarrier();
    const harness = await startListenerServer(carrier);
    try {
      const evil = await rawRequest(harness.port, {
        path: "/health",
        headers: { Host: "evil.example:4317" },
      });
      expect(evil.status).toBe(403);
      expect(JSON.parse(evil.body).error.message).toMatch(/loopback 白名单/);
      // 围栏先于一切路由：指令通道同样被挡，carrier 零接触。
      const blocked = await rawRequest(harness.port, {
        method: "POST",
        path: "/api/commands",
        headers: { Host: `127.0.0.1:${harness.port + 1}`, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "abortTurn" }),
      });
      expect(blocked.status).toBe(403);
      expect(carrier.send).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("合法指令投递成功回 202，carrier 收到原样对象", async () => {
    const carrier = fakeCarrier();
    const harness = await startListenerServer(carrier);
    try {
      const command = { kind: "abortTurn" } as RuntimeCommand;
      const res = await rawRequest(harness.port, {
        method: "POST",
        path: "/api/commands",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command),
      });
      expect(res.status).toBe(202);
      expect(carrier.send).toHaveBeenCalledTimes(1);
      expect(carrier.send).toHaveBeenCalledWith(command);
    } finally {
      await harness.close();
    }
  });

  it("400 矩阵：非法 JSON、空 body、未知 kind、形状错误统一错误体", async () => {
    const carrier = fakeCarrier();
    const harness = await startListenerServer(carrier);
    try {
      const cases: Array<{ label: string; body: string }> = [
        { label: "非法 JSON", body: "{not json" },
        { label: "空 body", body: "" },
        { label: "未知 kind", body: JSON.stringify({ kind: "nope" }) },
        // abortTurn 无字段约束、多余字段不拦（白名单只验必备项），故用缺 requestId 的真形状错误。
        { label: "缺必备字段", body: JSON.stringify({ kind: "pluginsList" }) },
      ];
      for (const c of cases) {
        const res = await rawRequest(harness.port, {
          method: "POST",
          path: "/api/commands",
          headers: { "Content-Type": "application/json" },
          body: c.body,
        });
        expect(res.status, c.label).toBe(400);
        const parsed = JSON.parse(res.body) as { error: { name: string; message: string } };
        expect(parsed.error.name).toBe("CommandShapeError");
        expect(typeof parsed.error.message).toBe("string");
      }
      expect(carrier.send).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("请求体超 1MB：回干净 400 而非连接重置", async () => {
    const carrier = fakeCarrier();
    const harness = await startListenerServer(carrier);
    try {
      const oversized = JSON.stringify({
        kind: "sendUserMessage",
        text: "x".repeat(1024 * 1024 + 16),
      });
      const res = await rawRequest(harness.port, {
        method: "POST",
        path: "/api/commands",
        headers: { "Content-Type": "application/json" },
        body: oversized,
      });
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error.message).toMatch(/1MB/);
      expect(carrier.send).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it("409：carrier 抛 RuntimeBusyError（按 .name 映射，不依赖 instanceof）", async () => {
    const busy = new Error("已有 turn 在飞");
    busy.name = "RuntimeBusyError";
    const carrier = fakeCarrier(async () => {
      throw busy;
    });
    const harness = await startListenerServer(carrier);
    try {
      const res = await rawRequest(harness.port, {
        method: "POST",
        path: "/api/commands",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "sendUserMessage", text: "撞车" }),
      });
      expect(res.status).toBe(409);
      expect(JSON.parse(res.body).error.name).toBe("RuntimeBusyError");
    } finally {
      await harness.close();
    }
  });

  it("500：carrier 其他异常不外泄堆栈，只归一化 name/message", async () => {
    const carrier = fakeCarrier(async () => {
      throw new Error("内核炸了");
    });
    const harness = await startListenerServer(carrier);
    try {
      const res = await rawRequest(harness.port, {
        method: "POST",
        path: "/api/commands",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "abortTurn" }),
      });
      expect(res.status).toBe(500);
      const body = JSON.parse(res.body) as { error: { name: string; message: string } };
      expect(body.error).toEqual({ name: "Error", message: "内核炸了" });
      expect(res.body).not.toContain("at ");
    } finally {
      await harness.close();
    }
  });

  it("405：GET 指令通道与静态面非 GET 方法", async () => {
    const harness = await startListenerServer(fakeCarrier());
    try {
      const getCommand = await rawRequest(harness.port, { path: "/api/commands" });
      expect(getCommand.status).toBe(405);
      const deleteRoot = await rawRequest(harness.port, { method: "DELETE", path: "/" });
      expect(deleteRoot.status).toBe(405);
    } finally {
      await harness.close();
    }
  });

  it("426：用 HTTP 访问 WS 专属路径，提示升级", async () => {
    const harness = await startListenerServer(fakeCarrier());
    try {
      const res = await rawRequest(harness.port, { path: "/api/events" });
      expect(res.status).toBe(426);
      expect(JSON.parse(res.body).error.message).toMatch(/WebSocket/);
    } finally {
      await harness.close();
    }
  });

  it("静态面三分支：notBuilt 提示页 200、forbidden 映 404、file 真实流式下发", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "warpcode-http-static-"));
    const file = join(tmpDir, "app.js");
    writeFileSync(file, "export const x = 1;");
    try {
      const notBuilt = await startListenerServer(
        fakeCarrier(),
        fakeStatic({ kind: "notBuilt", html: "<p>build me</p>" }),
      );
      try {
        const res = await rawRequest(notBuilt.port, { path: "/" });
        expect(res.status).toBe(200);
        expect(res.headers["content-type"]).toMatch(/text\/html/);
        expect(res.body).toContain("build me");
      } finally {
        await notBuilt.close();
      }

      const forbidden = await startListenerServer(
        fakeCarrier(),
        fakeStatic({ kind: "forbidden" }),
      );
      try {
        const res = await rawRequest(forbidden.port, { path: "/../secret" });
        expect(res.status).toBe(404);
      } finally {
        await forbidden.close();
      }

      const served = await startListenerServer(
        fakeCarrier(),
        fakeStatic({ kind: "file", absolutePath: file, mime: "text/javascript; charset=utf-8" }),
      );
      try {
        const res = await rawRequest(served.port, { path: "/app.js" });
        expect(res.status).toBe(200);
        expect(res.headers["content-type"]).toMatch(/text\/javascript/);
        expect(res.body).toContain("export const x");
      } finally {
        await served.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
