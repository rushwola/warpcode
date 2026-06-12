import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { LlmToolCallContent } from "../src/llm/provider.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { readFileTool } from "../src/tools/read-file.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("tool registry", () => {
  it("registers tools and exposes LLM tool definitions", () => {
    const registry = new ToolRegistry();
    registry.register(readFileTool);

    expect(registry.get("read_file")).toBe(readFileTool);
    expect(registry.toLlmToolDefinitions()).toEqual([
      {
        name: "read_file",
        description: readFileTool.description,
        inputSchema: readFileTool.inputSchema,
      },
    ]);
  });
});

describe("tool executor", () => {
  it("executes read_file and returns an LLM tool result", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "LoopForge README", "utf8");

    const registry = new ToolRegistry();
    registry.register(readFileTool);
    const executor = new ToolExecutor(registry);
    const toolCall = createToolCall("read_file", { path: "README.md" });

    await expect(
      executor.execute(toolCall, { workspace: createWorkspace(root) }),
    ).resolves.toEqual({
      type: "tool_result",
      toolCallId: "call_1",
      content: "LoopForge README",
      isError: undefined,
    });
  });

  it("returns an error result for unknown tools", async () => {
    const executor = new ToolExecutor(new ToolRegistry());

    await expect(
      executor.execute(createToolCall("missing_tool", {}), { workspace: createWorkspace(process.cwd()) }),
    ).resolves.toMatchObject({
      type: "tool_result",
      toolCallId: "call_1",
      isError: true,
    });
  });
});

function createToolCall(name: string, input: unknown): LlmToolCallContent {
  return {
    type: "tool_call",
    id: "call_1",
    name,
    input,
  };
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "loopforge-tools-"));
  tempDirs.push(dir);
  return dir;
}
