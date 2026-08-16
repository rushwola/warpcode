import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { StdioTransport } from "../src/mcp/transport/stdio.js";
import type { JsonRpcRequest } from "../src/mcp/json-rpc.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, "fixtures", "mcp-server", "server.mjs");

function newTransport(args: string[] = []) {
  return new StdioTransport({
    command: process.execPath,
    args: [FIXTURE, ...args],
    env: {},
    cwd: here,
  });
}

describe("StdioTransport", () => {
  const transports: StdioTransport[] = [];
  afterEach(async () => {
    for (const t of transports.splice(0)) {
      await t.close();
    }
  });

  function track(t: StdioTransport) {
    transports.push(t);
    return t;
  }

  function request(id: number, method: string, params?: unknown): JsonRpcRequest {
    return { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
  }

  it("完成 initialize 请求/响应往返", async () => {
    const t = track(newTransport());
    const messages: unknown[] = [];
    t.on({
      onMessage: (m) => messages.push(m),
      onClose: () => {},
      onError: (e) => { throw e; },
    });
    await t.start();
    await t.send(request(1, "initialize", {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "warpcode-test", version: "0.0.0" },
      capabilities: {},
    }));

    const resp = await waitFor(() => messages.find((m) => isResponseWithId(m, 1)));
    expect((resp as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("fixture-mcp-server");
  });

  it("把 initialize 返回的 instructions 透传上来", async () => {
    const t = track(newTransport(["--instructions", "use the echo tool"]));
    const messages: unknown[] = [];
    t.on({ onMessage: (m) => messages.push(m), onClose: () => {}, onError: (e) => { throw e; } });
    await t.start();
    await t.send(request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} }));
    const resp = await waitFor(() => messages.find((m) => isResponseWithId(m, 1)));
    expect((resp as { result: { instructions?: string } }).result.instructions).toBe("use the echo tool");
  });

  it("tools/list 返回夹具工具", async () => {
    const t = track(newTransport(["--tools", "3"]));
    const messages: unknown[] = [];
    t.on({ onMessage: (m) => messages.push(m), onClose: () => {}, onError: (e) => { throw e; } });
    await t.start();
    await t.send(request(1, "tools/list", {}));
    const resp = await waitFor(() => messages.find((m) => isResponseWithId(m, 1)));
    const tools = (resp as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(tools.map((x) => x.name)).toEqual(["echo", "tool_0", "tool_1"]);
  });

  it("close 后触发 onClose 并清理子进程", async () => {
    const t = track(newTransport());
    let closeReason: unknown = null;
    t.on({ onMessage: () => {}, onClose: (r) => { closeReason = r; }, onError: () => {} });
    await t.start();
    await t.close();
    expect(closeReason).not.toBeNull();
    // close 幂等
    await expect(t.close()).resolves.toBeUndefined();
  });
});

function isResponseWithId(m: unknown, id: number): boolean {
  return !!m && typeof m === "object" && "id" in m && (m as { id: unknown }).id === id;
}

async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const start = Date.now();
  return new Promise<T>((resolve, reject) => {
    const tick = () => {
      const v = predicate();
      if (v !== undefined) return resolve(v);
      if (Date.now() - start > timeoutMs) return reject(new Error("timeout waiting for message"));
      setTimeout(tick, 10);
    };
    tick();
  });
}
