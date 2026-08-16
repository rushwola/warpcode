import { describe, expect, it } from "vitest";

import { ToolRegistry } from "../src/tools/registry.js";
import { parseToolList } from "../src/mcp/discovery/tools.js";
import { createMcpToolDefinition } from "../src/mcp/projection.js";
import type { McpServerHandle, McpToolCaller, McpToolDescriptor } from "../src/mcp/types.js";
import type { ToolResult } from "../src/tools/types.js";

const handle: Pick<McpServerHandle, "id" | "normalizedName"> = {
  id: "GitHub",
  normalizedName: "github",
};

const noopCaller: McpToolCaller = {
  async callTool(): Promise<ToolResult> {
    return { content: "ok" };
  },
};

describe("parseToolList (discovery)", () => {
  it("解析 annotations 与 _meta，并跳过非法工具", () => {
    const tools = parseToolList([
      {
        name: "search",
        description: "search repos",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, title: "Search" },
        _meta: { "warpcode/alwaysLoad": true, "warpcode/searchHint": "find code" },
      },
      { name: "" }, // 非法：空名
      { description: "no name" }, // 非法
      "garbage",
    ]);
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: "search",
      alwaysLoad: true,
      searchHint: "find code",
    });
    expect(tools[0].annotations).toMatchObject({ readOnlyHint: true, title: "Search" });
  });

  it("anthropic 命名空间的 _meta 同样识别", () => {
    const tools = parseToolList([
      { name: "x", _meta: { "anthropic/alwaysLoad": true, "anthropic/searchHint": "h" } },
    ]);
    expect(tools[0].alwaysLoad).toBe(true);
    expect(tools[0].searchHint).toBe("h");
  });

  it("清洗工具名中的零宽字符", () => {
    const tools = parseToolList([{ name: "e​cho" }]); // 含零宽空格 U+200B
    expect(tools[0].name).toBe("echo");
  });
});

describe("createMcpToolDefinition (projection)", () => {
  it("工具全名 mcp__<prefix>__<tool>，deferred 默认 true", () => {
    const tool = createMcpToolDefinition(handle, { name: "create_issue", inputSchema: { type: "object", properties: {} } }, noopCaller);
    expect(tool.name).toBe("mcp__github__create_issue");
    expect(tool.deferred).toBe(true);
    expect(tool.description).toContain("[MCP: GitHub]");
  });

  it("alwaysLoad 工具 deferred=false；readOnlyHint 映射 isReadOnly", () => {
    const desc: McpToolDescriptor = {
      name: "read",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      alwaysLoad: true,
    };
    const tool = createMcpToolDefinition(handle, desc, noopCaller);
    expect(tool.deferred).toBe(false);
    expect(tool.isReadOnly).toBe(true);
  });

  it("run() 把参数透传给 caller.callTool", async () => {
    const calls: unknown[] = [];
    const caller: McpToolCaller = {
      async callTool(serverId, toolName, args, signal): Promise<ToolResult> {
        calls.push({ serverId, toolName, args, hasSignal: !!signal });
        return { content: "done" };
      },
    };
    const tool = createMcpToolDefinition(handle, { name: "x", inputSchema: { type: "object", properties: {} } }, caller);
    const controller = new AbortController();
    const result = await tool.run!({ a: 1 }, { workspace: {} as never, readTracker: {} as never, signal: controller.signal });
    expect(result.content).toBe("done");
    expect(calls[0]).toMatchObject({ serverId: "GitHub", toolName: "x", args: { a: 1 }, hasSignal: true });
  });
});

describe("ToolRegistry deferred 导出", () => {
  it("未加载的 deferred 工具不导出；加载后导出；非 deferred 始终导出", () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "builtin_ping", description: "builtin", inputSchema: { type: "object", properties: {} }, isReadOnly: true, isConcurrencySafe: true,
    });
    registry.register({
      name: "mcp__github__loaded", description: "[MCP: github] loaded", inputSchema: { type: "object", properties: {} }, isReadOnly: true, isConcurrencySafe: false, deferred: true,
    });
    registry.register({
      name: "mcp__github__hidden", description: "[MCP: github] hidden", inputSchema: { type: "object", properties: {} }, isReadOnly: true, isConcurrencySafe: false, deferred: true,
    });

    const loaded = new Set<string>(["mcp__github__loaded"]);

    // 不带 loaded 集合：所有 deferred 都不导出。
    expect(registry.toLlmToolDefinitions().map((t) => t.name)).toEqual(["builtin_ping"]);
    // 带 loaded 集合：命中的 deferred 导出，未命中的仍隐藏。
    expect(registry.toLlmToolDefinitions(loaded).map((t) => t.name).sort()).toEqual(
      ["builtin_ping", "mcp__github__loaded"].sort(),
    );
  });

  it("unregisterByPrefix 只删该前缀的工具，返回被删名单", () => {
    const registry = new ToolRegistry();
    registry.register({ name: "builtin", description: "", inputSchema: { type: "object", properties: {} }, isReadOnly: true, isConcurrencySafe: true });
    registry.register({ name: "mcp__gh__a", description: "", inputSchema: { type: "object", properties: {} }, isReadOnly: true, isConcurrencySafe: false, deferred: true });
    registry.register({ name: "mcp__gh__b", description: "", inputSchema: { type: "object", properties: {} }, isReadOnly: true, isConcurrencySafe: false, deferred: true });
    registry.register({ name: "mcp__linear__c", description: "", inputSchema: { type: "object", properties: {} }, isReadOnly: true, isConcurrencySafe: false, deferred: true });

    const removed = registry.unregisterByPrefix("mcp__gh").sort();
    expect(removed).toEqual(["mcp__gh__a", "mcp__gh__b"]);
    expect(registry.list().map((t) => t.name).sort()).toEqual(["builtin", "mcp__linear__c"].sort());
  });

  it("listDeferred 只返回 deferred 工具", () => {
    const registry = new ToolRegistry();
    registry.register({ name: "b", description: "", inputSchema: { type: "object", properties: {} }, isReadOnly: true, isConcurrencySafe: true });
    registry.register({ name: "mcp__s__d", description: "", inputSchema: { type: "object", properties: {} }, isReadOnly: true, isConcurrencySafe: false, deferred: true });
    expect(registry.listDeferred().map((t) => t.name)).toEqual(["mcp__s__d"]);
  });
});
