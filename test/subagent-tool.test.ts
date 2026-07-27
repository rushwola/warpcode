import { describe, expect, it } from "vitest";

import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolDefinition } from "../src/tools/types.js";
import { createSubagentTool } from "../src/tools/subagent-tool.js";
import type { SubagentResult } from "../src/subagent/types.js";

const fakeTool = (name: string, isReadOnly = true): ToolDefinition => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  isReadOnly,
  isConcurrencySafe: true,
  async run() {
    return { content: name };
  },
});

describe("createSubagentTool", () => {
  it("rejects empty tasks", async () => {
    const parent = new ToolRegistry();
    for (const name of ["read_file", "list_files", "glob", "grep"]) {
      parent.register(fakeTool(name));
    }
    const tool = createSubagentTool({ provider: null as never, model: "x", parentTools: parent, workspace: null as never });

    const result = await tool.run!({ tasks: [] }, null as never);
    expect(result.isError).toBeFalsy();
    expect(result.content).toBe("No tasks provided.");
  });

  it("rejects more than 5 tasks", async () => {
    const parent = new ToolRegistry();
    for (const name of ["read_file", "list_files", "glob", "grep"]) {
      parent.register(fakeTool(name));
    }
    const tool = createSubagentTool({ provider: null as never, model: "x", parentTools: parent, workspace: null as never });

    const result = await tool.run!(
      { tasks: Array.from({ length: 6 }, (_, i) => ({ description: `task ${i}` })) },
      null as never,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("maximum 5");
  });

  it("rejects empty task description", async () => {
    const parent = new ToolRegistry();
    for (const name of ["read_file", "list_files", "glob", "grep"]) {
      parent.register(fakeTool(name));
    }
    const tool = createSubagentTool({ provider: null as never, model: "x", parentTools: parent, workspace: null as never });

    const result = await tool.run!(
      { tasks: [{ description: "" }] },
      null as never,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("tasks[0].description");
  });

  it("rejects malformed task entries from untrusted model input", async () => {
    const parent = new ToolRegistry();
    for (const name of ["read_file", "list_files", "glob", "grep"]) {
      parent.register(fakeTool(name));
    }
    const tool = createSubagentTool({ provider: null as never, model: "x", parentTools: parent, workspace: null as never });

    const result = await tool.run!(
      { tasks: [null] } as never,
      null as never,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("tasks[0].description");
  });

  it("preserves partial failure order and metadata", async () => {
    const parent = new ToolRegistry();
    for (const name of ["read_file", "list_files", "glob", "grep"]) {
      parent.register(fakeTool(name));
    }

    const ok = async (task: string): Promise<SubagentResult> => ({
      task, status: "completed", summary: `found ${task}`, filesAccessed: [`${task}.ts`],
      stats: { turns: 1, toolCalls: 1, inputTokens: 8, outputTokens: 2 },
    });
    const failing = async (task: string): Promise<SubagentResult> => {
      throw new Error(`simulated failure for ${task}`);
    };
    let callCount = 0;
    const runner = async (task: string) => {
      callCount++;
      return callCount <= 2 ? ok(task) : failing(task);
    };
    const tool = createSubagentTool(
      { provider: null as never, model: "x", parentTools: parent, workspace: null as never },
      runner,
    );

    const result = await tool.run!(
      { tasks: [
        { description: "auth" },
        { description: "routing" },
        { description: "db" },
      ]},
      null as never,
    );

    expect(callCount).toBe(3);
    expect(result.isError).toBeFalsy();
    expect(result.metadata?.subagent).toMatchObject({
      count: 3,
      succeeded: 2,
      failed: 1,
    });
    expect(result.content).toContain("auth");
    expect(result.content).toContain("routing");
    expect(result.content).toContain("db");
  });
});