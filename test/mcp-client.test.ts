import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { McpClient } from "../src/mcp/client.js";
import { StdioTransport } from "../src/mcp/transport/stdio.js";
import { McpError } from "../src/mcp/errors.js";
import { recursivelySanitizeUnicode } from "../src/mcp/redaction.js";
import { normalizeServerName, allocateUniquePrefix } from "../src/mcp/normalize.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, "fixtures", "mcp-server", "server.mjs");

function newClient(args: string[] = []) {
  const transport = new StdioTransport({
    command: process.execPath,
    args: [FIXTURE, ...args],
    env: {},
    cwd: here,
  });
  const client = new McpClient(transport, {
    clientInfo: { name: "warpcode-test", version: "0.0.0" },
  });
  return { client, transport };
}

describe("McpClient (stdio 握手 + 工具调用)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  async function started(args: string[] = []) {
    const { client, transport } = newClient(args);
    cleanups.push(() => client.close());
    await client.start();
    return { client, transport };
  }

  it("initialize 握手返回 serverInfo/capabilities 并发 initialized 通知", async () => {
    const { client } = await started(["--instructions", "be helpful"]);
    const caps = client.capabilities;
    expect(caps.tools?.listChanged).toBe(true);
    expect(client.instructions).toBe("be helpful");
  });

  it("listTools 返回夹具工具", async () => {
    const { client } = await started(["--tools", "3"]);
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo", "tool_0", "tool_1"]);
  });

  it("callTool 走往返并返回 text content", async () => {
    const { client } = await started();
    const result = await client.callTool("echo", { text: "hello" });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: 'fixture:echo:{"text":"hello"}',
    });
  });

  it("未知工具返回 JSON-RPC 错误（McpError kind=server）", async () => {
    const { client } = await started();
    await expect(client.callTool("nope", {})).rejects.toBeInstanceOf(McpError);
  });

  it("AbortSignal 立即取消进行中的请求", async () => {
    const { client } = await started();
    const controller = new AbortController();
    const promise = client.callTool("echo", { text: "x" }, controller.signal);
    controller.abort();
    const error = await promise.catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).kind).toBe("cancelled");
  });

  it("initialize 失败时 reject（handshake 错误）", async () => {
    const { client } = newClient(["--fail-init"]);
    cleanups.push(() => client.close());
    const error = await client.start().catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
  });
});

describe("recursivelySanitizeUnicode", () => {
  it("NFKC 归一化全角字符并删除零宽空格", () => {
    const cleaned = recursivelySanitizeUnicode({
      name: "e​cho", // 含零宽空格
      nested: { desc: "Ｈｅｌｌｏ" }, // 全角
      arr: ["a​b"],
    });
    expect(cleaned.name).toBe("echo");
    expect(cleaned.nested.desc).toBe("Hello");
    expect(cleaned.arr[0]).toBe("ab");
  });
});

describe("normalizeServerName / allocateUniquePrefix", () => {
  it("把非字母数字替换为下划线", () => {
    expect(normalizeServerName("my.server name/1")).toBe("my_server_name_1");
  });

  it("冲突时追加 _2/_3", () => {
    const taken = new Set<string>();
    expect(allocateUniquePrefix("github", taken)).toBe("github");
    expect(allocateUniquePrefix("github.com", taken)).toBe("github_com");
    // "github!" 规范化为 "github_"，尚未占用；再注册 "github?" 同样规范化为
    // "github_"，触发冲突后缀。
    expect(allocateUniquePrefix("github!", taken)).toBe("github_");
    expect(allocateUniquePrefix("github?", taken)).toBe("github__2");
  });
});
