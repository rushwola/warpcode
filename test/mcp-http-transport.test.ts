import { describe, expect, it } from "vitest";

import { HttpTransport } from "../src/mcp/transport/http.js";
import { McpError } from "../src/mcp/errors.js";
import type { JsonRpcMessage } from "../src/mcp/json-rpc.js";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string> ?? {}) },
    ...init,
  });
}

function sseResponse(chunks: string[], init: ResponseInit = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", ...(init.headers as Record<string, string> ?? {}) },
    ...init,
  });
}

describe("HttpTransport", () => {
  it("解析单个 JSON 响应", async () => {
    const received: JsonRpcMessage[] = [];
    const transport = new HttpTransport({
      url: "https://mcp.example/api",
      fetchImpl: async () => jsonResponse({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
    });
    transport.on({ onMessage: (m) => received.push(m), onClose: () => {}, onError: () => {} });
    await transport.start();
    await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(received).toHaveLength(1);
    expect((received[0] as { result: unknown }).result).toEqual({ ok: true });
  });

  it("解析 SSE 流的多个 message 帧", async () => {
    const received: JsonRpcMessage[] = [];
    const transport = new HttpTransport({
      url: "https://mcp.example/api",
      fetchImpl: async () =>
        sseResponse([
          "event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: 1, result: { a: 1 } }) + "\n\n",
          "event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: 2, result: { b: 2 } }) + "\n\n",
        ]),
    });
    transport.on({ onMessage: (m) => received.push(m), onClose: () => {}, onError: () => {} });
    await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(received).toHaveLength(2);
    expect((received[0] as { id: number }).id).toBe(1);
    expect((received[1] as { id: number }).id).toBe(2);
  });

  it("解析 CRLF 行尾的 SSE 帧（DeepWiki 等真实 server 用 \\r\\n）", async () => {
    const received: JsonRpcMessage[] = [];
    // 模拟 DeepWiki：event:/data: 行用 \r\n，事件边界 \r\n\r\n。
    const frame = "event: message\r\ndata: "
      + JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "DeepWiki" } } })
      + "\r\n\r\n";
    const transport = new HttpTransport({
      url: "https://mcp.deepwiki.com/mcp",
      fetchImpl: async () => sseResponse([frame]),
    });
    transport.on({ onMessage: (m) => received.push(m), onClose: () => {}, onError: () => {} });
    await transport.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(received).toHaveLength(1);
    expect((received[0] as { id: number }).id).toBe(1);
    expect(
      ((received[0] as { result: { serverInfo: { name: string } } }).result.serverInfo.name),
    ).toBe("DeepWiki");
  });

  it("捕获并回带 Mcp-Session-Id", async () => {
    let capturedHeaders: Record<string, string> = {};
    const transport = new HttpTransport({
      url: "https://mcp.example/api",
      fetchImpl: async (_url, init) => {
        capturedHeaders = (init?.headers as Record<string, string>) ?? {};
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, {
          headers: { "Mcp-Session-Id": "sess-abc" },
        });
      },
    });
    transport.on({ onMessage: () => {}, onClose: () => {}, onError: () => {} });
    await transport.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    // 第一次请求还没有 session id；响应后捕获。
    await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(capturedHeaders["mcp-session-id"] ?? capturedHeaders["Mcp-Session-Id"]).toBe("sess-abc");
  });

  it("401 抛出（上层据此判 needs-auth）", async () => {
    const transport = new HttpTransport({
      url: "https://mcp.example/api",
      fetchImpl: async () => new Response("unauthorized", { status: 401 }),
    });
    transport.on({ onMessage: () => {}, onClose: () => {}, onError: () => {} });
    await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "initialize" })).rejects.toThrow();
  });

  it("401 把 WWW-Authenticate 透传到 McpError.authChallenge（隐式 OAuth 发现依据）", async () => {
    const challenge = 'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"';
    const transport = new HttpTransport({
      url: "https://mcp.example/api",
      fetchImpl: async () =>
        new Response("unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": challenge },
        }),
    });
    transport.on({ onMessage: () => {}, onClose: () => {}, onError: () => {} });
    const err = await transport
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" })
      .then(() => null, (e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).kind).toBe("auth");
    expect((err as McpError).authChallenge).toBe(challenge);
  });

  it("401 无 WWW-Authenticate 时 authChallenge 为 undefined（按纯静态头 401 处理）", async () => {
    const transport = new HttpTransport({
      url: "https://mcp.example/api",
      fetchImpl: async () => new Response("unauthorized", { status: 401 }),
    });
    transport.on({ onMessage: () => {}, onClose: () => {}, onError: () => {} });
    const err = await transport
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" })
      .then(() => null, (e) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).authChallenge).toBeUndefined();
  });

  it("5xx 重试一次后成功", async () => {
    let calls = 0;
    const transport = new HttpTransport({
      url: "https://mcp.example/api",
      fetchImpl: async () => {
        calls++;
        if (calls === 1) return new Response("busy", { status: 503 });
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { retried: true } });
      },
    });
    const received: JsonRpcMessage[] = [];
    transport.on({ onMessage: (m) => received.push(m), onClose: () => {}, onError: () => {} });
    await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(calls).toBe(2);
    expect(received).toHaveLength(1);
  });
});
