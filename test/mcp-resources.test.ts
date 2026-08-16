import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { ResourceCatalog } from "../src/mcp/discovery/resources.js";
import { normalizeReadResourceResult } from "../src/mcp/call/resource.js";
import { createMcpResourceTools, type McpResourceToolBackend } from "../src/tools/mcp-resource-tools.js";
import { createWorkspace } from "../src/workspace/workspace.js";
import type { McpReadResourceResult, McpResourceDescriptor } from "../src/mcp/types.js";

const tempDirs: string[] = [];
async function makeCwd(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-mcp-res-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function descriptor(uri: string, over: Partial<McpResourceDescriptor> = {}): McpResourceDescriptor {
  return { uri, name: over.name ?? path.basename(uri), ...over };
}

describe("ResourceCatalog", () => {
  it("首次 get 调 fetcher，二次命中缓存", async () => {
    const catalog = new ResourceCatalog();
    let calls = 0;
    const fetcher = async () => {
      calls++;
      return [descriptor("file:///a.txt")];
    };
    const first = await catalog.get("s1", fetcher);
    const second = await catalog.get("s1", fetcher);
    expect(calls).toBe(1);
    expect(first).toEqual(second);
  });

  it("force:true 跳过缓存重新拉取", async () => {
    const catalog = new ResourceCatalog();
    let calls = 0;
    const fetcher = async () => {
      calls++;
      return [descriptor(`file:///${calls}.txt`)];
    };
    await catalog.get("s1", fetcher);
    const refreshed = await catalog.get("s1", fetcher, { force: true });
    expect(calls).toBe(2);
    expect(refreshed[0].uri).toBe("file:///2.txt");
  });

  it("invalidate 清缓存", async () => {
    const catalog = new ResourceCatalog();
    let calls = 0;
    const fetcher = async () => {
      calls++;
      return [descriptor("file:///a.txt")];
    };
    await catalog.get("s1", fetcher);
    catalog.invalidate("s1");
    await catalog.get("s1", fetcher);
    expect(calls).toBe(2);
  });

  it("并发 get 复用同一个 in-flight Promise", async () => {
    const catalog = new ResourceCatalog();
    let calls = 0;
    const fetcher = () =>
      new Promise<McpResourceDescriptor[]>((resolve) => {
        calls++;
        setTimeout(() => resolve([descriptor("file:///a.txt")]), 20);
      });
    await Promise.all([
      catalog.get("s1", fetcher),
      catalog.get("s1", fetcher),
      catalog.get("s1", fetcher),
    ]);
    expect(calls).toBe(1);
  });

  it("过滤掉无 uri 的非法项", async () => {
    const catalog = new ResourceCatalog();
    const list = await catalog.get("s1", async () => [
      descriptor("file:///good.txt"),
      { uri: "", name: "bad" } as McpResourceDescriptor,
      { name: "no-uri" } as unknown as McpResourceDescriptor,
    ]);
    expect(list.map((r) => r.uri)).toEqual(["file:///good.txt"]);
  });
});

describe("normalizeReadResourceResult", () => {
  it("文本 resource 内联，包 untrusted 边界并清洗", async () => {
    const cwd = await makeCwd();
    const ws = createWorkspace(cwd);
    const result: McpReadResourceResult = {
      contents: [{ uri: "file:///a.txt", mimeType: "text/plain", text: "hello world" }],
    };
    const out = await normalizeReadResourceResult(result, { serverLabel: "fs", uri: "file:///a.txt", workspace: ws });
    expect(out.content).toContain("hello world");
    expect(out.content).toContain("file:///a.txt");
    expect(out.content).toContain("begin untrusted MCP content");
  });

  it("二进制 blob 落盘到 .warpcode/tmp/mcp/，不回灌 base64", async () => {
    const cwd = await makeCwd();
    const ws = createWorkspace(cwd);
    const payload = Buffer.from("binary-bytes", "utf8").toString("base64");
    const result: McpReadResourceResult = {
      contents: [{ uri: "file:///image.png", mimeType: "image/png", blob: payload }],
    };
    const out = await normalizeReadResourceResult(result, { serverLabel: "fs", uri: "file:///image.png", workspace: ws });
    expect(out.content).toContain("binary resource");
    expect(out.content).not.toContain(payload);
    const match = out.content.match(/saved to (\.warpcode\/tmp\/mcp\/[^\s\]]+)/);
    expect(match).not.toBeNull();
    const abs = ws.resolvePath(match![1]);
    const saved = await readFile(abs);
    expect(saved.toString("utf8")).toBe("binary-bytes");
  });

  it("空 contents 给出提示", async () => {
    const cwd = await makeCwd();
    const ws = createWorkspace(cwd);
    const out = await normalizeReadResourceResult({ contents: [] }, { serverLabel: "s", uri: "u", workspace: ws });
    expect(out.content).toContain("no content");
  });
});

describe("mcp resource meta-tools", () => {
  function makeBackend(
    resources: Record<string, McpResourceDescriptor[]> = {},
    reads: Record<string, McpReadResourceResult> = {},
  ): McpResourceToolBackend {
    return {
      listResourceServers: () =>
        Object.keys(resources).map((id) => ({ id, normalizedName: id.toLowerCase() })),
      listServerResources: async (serverId) => {
        if (serverId) return [{ serverId, resources: resources[serverId] ?? [] }];
        return Object.entries(resources).map(([serverId, rs]) => ({ serverId, resources: rs }));
      },
      readServerResource: async (serverId, uri) =>
        reads[`${serverId}|${uri}`] ?? { contents: [] },
    };
  }

  function toolCtx(cwd: string, signal?: AbortSignal) {
    return {
      workspace: createWorkspace(cwd),
      readTracker: {} as never,
      ...(signal ? { signal } : {}),
    };
  }

  it("mcp_list_resources 聚合所有 server 的资源", async () => {
    const cwd = await makeCwd();
    const backend = makeBackend({
      fs: [descriptor("file:///a.txt", { description: "a file", mimeType: "text/plain" })],
      git: [descriptor("git://repo/README.md")],
    });
    const [listTool] = createMcpResourceTools(backend);
    const result = await listTool.run!({}, toolCtx(cwd));
    expect(result.content).toContain("file:///a.txt");
    expect(result.content).toContain("git://repo/README.md");
    expect(result.content).toContain("a file");
  });

  it("mcp_list_resources 可按 server 过滤，未知 server 报错", async () => {
    const cwd = await makeCwd();
    const backend = makeBackend({ fs: [descriptor("file:///a.txt")] });
    const [listTool] = createMcpResourceTools(backend);
    const ok = await listTool.run!({ server: "fs" }, toolCtx(cwd));
    expect(ok.content).toContain("file:///a.txt");
    const bad = await listTool.run!({ server: "nope" }, toolCtx(cwd));
    expect(bad.isError).toBe(true);
  });

  it("无资源时返回明确提示", async () => {
    const cwd = await makeCwd();
    const [listTool] = createMcpResourceTools(makeBackend({}));
    const result = await listTool.run!({}, toolCtx(cwd));
    expect(result.content).toContain("No resources");
  });

  it("mcp_read_resource 读取并归一化", async () => {
    const cwd = await makeCwd();
    const backend = makeBackend(
      { fs: [descriptor("file:///a.txt")] },
      { "fs|file:///a.txt": { contents: [{ uri: "file:///a.txt", text: "contents-here" }] } },
    );
    const [, readTool] = createMcpResourceTools(backend);
    const result = await readTool.run!({ server: "fs", uri: "file:///a.txt" }, toolCtx(cwd));
    expect(result.content).toContain("contents-here");
  });

  it("mcp_read_resource 缺参数或未知 server 报错", async () => {
    const cwd = await makeCwd();
    const [, readTool] = createMcpResourceTools(makeBackend({}));
    const missing = await readTool.run!({ server: "fs" }, toolCtx(cwd));
    expect(missing.isError).toBe(true);
    const unknown = await readTool.run!({ server: "ghost", uri: "u" }, toolCtx(cwd));
    expect(unknown.isError).toBe(true);
  });
});
