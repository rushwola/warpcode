import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { LlmToolCallContent } from "../src/llm/provider.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { compileGlobPattern, globTool } from "../src/tools/glob.js";
import { grepTool } from "../src/tools/grep.js";
import { listFilesTool } from "../src/tools/list-files.js";
import { MAX_FILE_BYTES, MAX_GLOB_MATCHES, MAX_GREP_MATCHES, MAX_LIST_ENTRIES } from "../src/tools/limits.js";
import { readFileTool } from "../src/tools/read-file.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("tool registry", () => {
  it("registers tools and exposes LLM tool definitions", () => {
    const registry = createReadToolsRegistry();

    expect(registry.get("read_file")).toBe(readFileTool);
    expect(registry.toLlmToolDefinitions().map((tool) => tool.name)).toEqual([
      "read_file",
      "list_files",
      "glob",
      "grep",
    ]);
  });
});

describe("tool executor", () => {
  it("executes read_file and returns an LLM tool result", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "LoopForge README", "utf8");

    const executor = new ToolExecutor(createReadToolsRegistry());
    const toolCall = createToolCall("read_file", { path: "README.md" });

    await expect(
      executor.execute(toolCall, { workspace: createWorkspace(root) }),
    ).resolves.toEqual({
      type: "tool_result",
      toolCallId: "call_1",
      content: "LoopForge README",
      isError: undefined,
      metadata: {
        path: "README.md",
        sizeBytes: "LoopForge README".length,
        truncated: false,
      },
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

describe("read_file", () => {
  it("returns an error when reading a directory", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"));

    const executor = new ToolExecutor(createReadToolsRegistry());

    await expect(
      executor.execute(createToolCall("read_file", { path: "src" }), { workspace: createWorkspace(root) }),
    ).resolves.toMatchObject({
      isError: true,
      content: "Path is a directory: src",
    });
  });

  it("truncates large files", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "large.txt"), "a".repeat(MAX_FILE_BYTES + 1), "utf8");

    const executor = new ToolExecutor(createReadToolsRegistry());
    const result = await executor.execute(
      createToolCall("read_file", { path: "large.txt" }),
      { workspace: createWorkspace(root) },
    );

    expect(result.content.startsWith("File truncated:")).toBe(true);
    expect(result.metadata).toMatchObject({ truncated: true, sizeBytes: MAX_FILE_BYTES + 1 });
  });
});

describe("list_files", () => {
  it("lists sorted direct children", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "README.md"), "readme", "utf8");

    const executor = new ToolExecutor(createReadToolsRegistry());

    await expect(
      executor.execute(createToolCall("list_files", {}), { workspace: createWorkspace(root) }),
    ).resolves.toMatchObject({
      content: ["[dir] src", "[file] README.md"].join("\n"),
      metadata: { path: ".", entryCount: 2, truncated: false },
    });
  });

  it("truncates long directory listings", async () => {
    const root = await createTempDir();

    for (let index = 0; index < MAX_LIST_ENTRIES + 1; index++) {
      await writeFile(path.join(root, `file-${String(index).padStart(3, "0")}.txt`), "x", "utf8");
    }

    const executor = new ToolExecutor(createReadToolsRegistry());
    const result = await executor.execute(createToolCall("list_files", {}), {
      workspace: createWorkspace(root),
    });

    expect(result.content.startsWith("Result truncated:")).toBe(true);
    expect(result.metadata).toMatchObject({ entryCount: MAX_LIST_ENTRIES + 1, truncated: true });
  });
});

describe("glob", () => {
  it("compiles supported glob patterns", () => {
    expect(compileGlobPattern("*.md").test("README.md")).toBe(true);
    expect(compileGlobPattern("*.md").test("docs/README.md")).toBe(false);
    expect(compileGlobPattern("src/*.ts").test("src/main.ts")).toBe(true);
    expect(compileGlobPattern("src/*.ts").test("src/nested/main.ts")).toBe(false);
    expect(compileGlobPattern("src/**/*.ts").test("src/main.ts")).toBe(true);
    expect(compileGlobPattern("src/**/*.ts").test("src/nested/main.ts")).toBe(true);
    expect(compileGlobPattern("**/*.ts").test("src/main.ts")).toBe(true);
  });

  it("rejects unsupported glob syntax", () => {
    expect(() => compileGlobPattern("src/*.{ts,js}")).toThrow("glob only supports * and **");
  });

  it("matches files and skips ignored directories", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"));
    await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(root, "src", "main.ts"), "source", "utf8");
    await writeFile(path.join(root, "node_modules", "pkg", "index.ts"), "dependency", "utf8");

    const executor = new ToolExecutor(createReadToolsRegistry());

    await expect(
      executor.execute(createToolCall("glob", { pattern: "**/*.ts" }), { workspace: createWorkspace(root) }),
    ).resolves.toMatchObject({
      content: "src/main.ts",
      metadata: { pattern: "**/*.ts", matchCount: 1, truncated: false },
    });
  });

  it("truncates many matches", async () => {
    const root = await createTempDir();

    for (let index = 0; index < MAX_GLOB_MATCHES + 1; index++) {
      await writeFile(path.join(root, `file-${String(index).padStart(3, "0")}.ts`), "x", "utf8");
    }

    const executor = new ToolExecutor(createReadToolsRegistry());
    const result = await executor.execute(createToolCall("glob", { pattern: "*.ts" }), {
      workspace: createWorkspace(root),
    });

    expect(result.content.startsWith("Result truncated:")).toBe(true);
    expect(result.metadata).toMatchObject({ matchCount: MAX_GLOB_MATCHES, truncated: true });
  });
});

describe("grep", () => {
  it("returns matching lines with file path and line number", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src", "main.ts"), "alpha\nbeta\nalpha beta", "utf8");

    const executor = new ToolExecutor(createReadToolsRegistry());

    await expect(
      executor.execute(createToolCall("grep", { pattern: "alpha", include: "**/*.ts" }), {
        workspace: createWorkspace(root),
      }),
    ).resolves.toMatchObject({
      content: ["src/main.ts:1:alpha", "src/main.ts:3:alpha beta"].join("\n"),
      metadata: { pattern: "alpha", include: "**/*.ts", matchCount: 2, truncated: false },
    });
  });

  it("returns an error for invalid regular expressions", async () => {
    const root = await createTempDir();
    const executor = new ToolExecutor(createReadToolsRegistry());

    await expect(
      executor.execute(createToolCall("grep", { pattern: "[" }), { workspace: createWorkspace(root) }),
    ).resolves.toMatchObject({
      isError: true,
    });
  });

  it("truncates many matches", async () => {
    const root = await createTempDir();
    await writeFile(
      path.join(root, "many.txt"),
      Array.from({ length: MAX_GREP_MATCHES + 1 }, () => "match").join("\n"),
      "utf8",
    );

    const executor = new ToolExecutor(createReadToolsRegistry());
    const result = await executor.execute(createToolCall("grep", { pattern: "match" }), {
      workspace: createWorkspace(root),
    });

    expect(result.content.startsWith("Result truncated:")).toBe(true);
    expect(result.metadata).toMatchObject({ matchCount: MAX_GREP_MATCHES, truncated: true });
  });
});

function createReadToolsRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(readFileTool);
  registry.register(listFilesTool);
  registry.register(globTool);
  registry.register(grepTool);
  return registry;
}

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
