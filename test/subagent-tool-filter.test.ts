import { describe, expect, it } from "vitest";

import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolDefinition } from "../src/tools/types.js";
import { createReadOnlyToolRegistry, READONLY_TOOL_WHITELIST } from "../src/subagent/tool-filter.js";

function tool(name: string, isReadOnly: boolean): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    isReadOnly,
    isConcurrencySafe: true,
    async run() {
      return { content: name };
    },
  };
}

describe("createReadOnlyToolRegistry", () => {
  it("copies exactly the four required read-only tools", () => {
    const parent = new ToolRegistry();
    for (const name of READONLY_TOOL_WHITELIST) parent.register(tool(name, true));
    parent.register(tool("edit_file", false));
    parent.register(tool("run_subagent", true));
    parent.register(tool("web_search", false));

    const filtered = createReadOnlyToolRegistry(parent);

    expect(filtered.list().map((entry) => entry.name)).toEqual(READONLY_TOOL_WHITELIST);
    expect(filtered.toLlmToolDefinitions().map((entry) => entry.name)).toEqual(
      READONLY_TOOL_WHITELIST,
    );
  });

  it("fails when a required tool is missing", () => {
    const parent = new ToolRegistry();
    for (const name of READONLY_TOOL_WHITELIST.slice(0, -1)) {
      parent.register(tool(name, true));
    }

    expect(() => createReadOnlyToolRegistry(parent)).toThrow(
      'Missing required subagent tool "grep"',
    );
  });

  it("fails when a required tool is not marked read-only", () => {
    const parent = new ToolRegistry();
    for (const name of READONLY_TOOL_WHITELIST) {
      parent.register(tool(name, name !== "grep"));
    }

    expect(() => createReadOnlyToolRegistry(parent)).toThrow(
      'Security: "grep" is not marked read-only',
    );
  });
});
