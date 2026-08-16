import { describe, expect, it } from "vitest";

import { diffToolLists, isToolDiffEmpty } from "../src/mcp/discovery/diff.js";
import type { McpToolDescriptor } from "../src/mcp/types.js";

function tool(name: string, over: Partial<McpToolDescriptor> = {}): McpToolDescriptor {
  return {
    name,
    inputSchema: { type: "object", properties: {} },
    ...over,
  };
}

describe("diffToolLists", () => {
  it("新增工具进 added", () => {
    const prev = [tool("a")];
    const next = [tool("a"), tool("b")];
    const diff = diffToolLists(prev, next);
    expect(diff.added.map((t) => t.name)).toEqual(["b"]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(isToolDiffEmpty(diff)).toBe(false);
  });

  it("移除工具进 removed", () => {
    const diff = diffToolLists([tool("a"), tool("b")], [tool("a")]);
    expect(diff.removed.map((t) => t.name)).toEqual(["b"]);
  });

  it("description 变化进 changed", () => {
    const diff = diffToolLists(
      [tool("a", { description: "old" })],
      [tool("a", { description: "new" })],
    );
    expect(diff.changed.map((t) => t.name)).toEqual(["a"]);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });

  it("inputSchema 变化进 changed", () => {
    const diff = diffToolLists(
      [tool("a", { inputSchema: { type: "object", properties: { x: { type: "string" } } } })],
      [tool("a", { inputSchema: { type: "object", properties: { y: { type: "number" } } } })],
    );
    expect(diff.changed.map((t) => t.name)).toEqual(["a"]);
  });

  it("annotations / alwaysLoad 变化进 changed", () => {
    expect(
      diffToolLists(
        [tool("a", { annotations: { readOnlyHint: true } })],
        [tool("a", { annotations: { readOnlyHint: false } })],
      ).changed,
    ).toHaveLength(1);
    expect(
      diffToolLists(
        [tool("a", { alwaysLoad: true })],
        [tool("a", { alwaysLoad: false })],
      ).changed,
    ).toHaveLength(1);
  });

  it("完全一致返回空 diff", () => {
    const list = [tool("a", { description: "d", annotations: { idempotentHint: true } })];
    expect(isToolDiffEmpty(diffToolLists(list, list))).toBe(true);
  });

  it("增删改同时存在时分别归类", () => {
    const prev = [tool("a"), tool("b"), tool("c")];
    const next = [tool("a", { description: "changed" }), tool("c"), tool("d")];
    const diff = diffToolLists(prev, next);
    expect(diff.changed.map((t) => t.name)).toEqual(["a"]);
    expect(diff.removed.map((t) => t.name)).toEqual(["b"]);
    expect(diff.added.map((t) => t.name)).toEqual(["d"]);
  });
});
