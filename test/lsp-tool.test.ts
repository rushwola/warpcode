import { describe, expect, it } from "vitest";

import { createLspTool } from "../src/tools/lsp-tool.js";
import type { LspWorkspaceSymbol } from "../src/lsp/types.js";

function sym(name: string, kind: number, p: string, line = 0): LspWorkspaceSymbol {
  return { name, kind, path: p, line, character: 0 };
}

/** 构造一个最小可用的 lsp 工具运行上下文与 manager stub。 */
function setup(opts: {
  workspaceSymbols?: LspWorkspaceSymbol[];
  typeDefinitions?: Awaited<ReturnType<ReturnType<typeof makeManager>["typeDefinition"]>>;
}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const manager = makeManager(opts, calls);
  const controller = { getManager: () => manager };
  const tool = createLspTool(controller as never);
  const workspace = {
    root: "/repo",
    resolvePath: (p: string) => `/repo/${p}`,
    readFile: async () => "export const x = 1\n",
  };
  const context = { workspace, signal: undefined } as never;
  return { tool, context, calls, manager };
}

function makeManager(
  opts: { workspaceSymbols?: LspWorkspaceSymbol[]; typeDefinitions?: unknown[] },
  calls: Array<{ method: string; args: unknown[] }>,
) {
  return {
    workspaceSymbolCalls: [] as Array<{ query: string; limit: number }>,
    hasServerForFile: () => true,
    touchFile: async () => undefined,
    log: () => undefined,
    listStatuses: () => [],
    documentSymbol: async () => [],
    async typeDefinition(...args: unknown[]) {
      calls.push({ method: "typeDefinition", args });
      return opts.typeDefinitions ?? [{ path: "/repo/src/types.ts", line: 9, character: 2 }];
    },
    async workspaceSymbol(query: string, _signal: unknown, limit = 50) {
      this.workspaceSymbolCalls.push({ query, limit });
      calls.push({ method: "workspaceSymbol", args: [query, limit] });
      return opts.workspaceSymbols ?? [];
    },
  };
}

describe("lsp tool — typeDefinition", () => {
  it("路由到 manager.typeDefinition，坐标 1-based 转 0-based", async () => {
    const { tool, context, calls } = setup({});
    const res = await tool.run!(
      { operation: "typeDefinition", filePath: "src/app.ts", line: 10, character: 3 },
      context,
    );
    expect(res.isError).not.toBe(true);
    const call = calls.find((c) => c.method === "typeDefinition");
    expect(call).toBeDefined();
    // 行/列应减 1（10→9, 3→2）
    expect(call!.args).toEqual(expect.arrayContaining([9, 2]));
    expect(res.content).toContain("types.ts");
  });
});

describe("lsp tool — workspaceSymbol filters", () => {
  const symbols: LspWorkspaceSymbol[] = [
    sym("UserService", 5, "/repo/src/svc/user.ts"), // class
    sym("User", 11, "/repo/src/types.ts"), // interface
    sym("getUser", 12, "/repo/src/svc/user.ts"), // function
    sym("User", 23, "/repo/src/structs.ts"), // struct
  ];

  it("空 query 合法且不过滤时返回所有", async () => {
    const { tool, context } = setup({ workspaceSymbols: symbols });
    const res = await tool.run!({ operation: "workspaceSymbol", query: "" }, context);
    expect(res.content).toContain("UserService");
    expect(res.content).toContain("getUser");
  });

  it("kind=class 只返回类", async () => {
    const { tool, context } = setup({ workspaceSymbols: symbols });
    const res = await tool.run!({ operation: "workspaceSymbol", query: "", kind: "class" }, context);
    expect(res.content).toContain("UserService");
    expect(res.content).not.toContain("getUser");
    expect(res.content).not.toContain("User (interface)");
  });

  it("kind=type 覆盖 class/interface/struct/enum/typeParameter", async () => {
    const { tool, context } = setup({ workspaceSymbols: symbols });
    const res = await tool.run!({ operation: "workspaceSymbol", query: "", kind: "type" }, context);
    expect(res.content).toContain("UserService"); // class
    expect(res.content).toContain("(interface)");
    expect(res.content).toContain("(struct)");
    expect(res.content).not.toContain("getUser (function)");
  });

  it("filePath 按路径子串过滤", async () => {
    const { tool, context } = setup({ workspaceSymbols: symbols });
    const res = await tool.run!(
      { operation: "workspaceSymbol", query: "", filePath: "types" },
      context,
    );
    expect(res.content).toContain("types.ts");
    expect(res.content).not.toContain("user.ts");
  });

  it("limit 硬顶 200", async () => {
    const many = Array.from({ length: 250 }, (_, i) => sym(`S${i}`, 5, `/repo/f${i}.ts`));
    const { tool, context, manager } = setup({ workspaceSymbols: many });
    await tool.run!({ operation: "workspaceSymbol", query: "", limit: 999 }, context);
    // manager 被请求的上限是 limit+20，但硬顶 200，故应 220（200+20）
    const last = manager.workspaceSymbolCalls.at(-1)!;
    expect(last.limit).toBe(220);
  });

  it("未知 kind 返回错误", async () => {
    const { tool, context } = setup({ workspaceSymbols: symbols });
    const res = await tool.run!({ operation: "workspaceSymbol", query: "", kind: "bogus" }, context);
    expect(res.isError).toBe(true);
  });
});
