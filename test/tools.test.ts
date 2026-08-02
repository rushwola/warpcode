import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { LlmToolCallContent } from "../src/llm/provider.js";
import { PermissionGate } from "../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";
import { renderUnifiedDiff } from "../src/tools/diff.js";
import { bashTool } from "../src/tools/bash.js";
import { editFileTool } from "../src/tools/edit-file.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { compileGlobPattern, globTool } from "../src/tools/glob.js";
import { grepTool } from "../src/tools/grep.js";
import { listFilesTool } from "../src/tools/list-files.js";
import { MAX_BASH_OUTPUT_BYTES, MAX_FILE_BYTES, MAX_GLOB_MATCHES, MAX_GREP_MATCHES, MAX_LIST_ENTRIES } from "../src/tools/limits.js";
import { hashContent, ReadTracker } from "../src/tools/read-tracker.js";
import { readFileTool } from "../src/tools/read-file.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolExecutionContext } from "../src/tools/types.js";
import type { PermissionPrompt } from "../src/permissions/types.js";
import { writeFileTool } from "../src/tools/write-file.js";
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
      "edit_file",
      "write_file",
      "bash",
    ]);
  });
});

describe("tool executor", () => {
  it("executes read_file and returns an LLM tool result", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "AgentLoom README", "utf8");

    const executor = createToolExecutor();
    const toolCall = createToolCall("read_file", { path: "README.md" });

    await expect(
      executor.execute(toolCall, createToolContext(root)),
    ).resolves.toEqual({
      type: "tool_result",
      toolCallId: "call_1",
      content: "AgentLoom README",
      isError: undefined,
      metadata: {
        path: "README.md",
        sizeBytes: "AgentLoom README".length,
        truncated: false,
      },
    });
  });

  it("does not run beforeToolCall when PermissionGate already denies the tool", async () => {
    const root = await createTempDir();
    const registry = new ToolRegistry();
    registry.register({
      name: "write_state",
      description: "write state",
      inputSchema: { type: "object", properties: {}, required: [] },
      isReadOnly: false,
      isConcurrencySafe: false,
      async run() {
        return { content: "ran" };
      },
    });
    const executor = new ToolExecutor(registry, new PermissionGate({
      mode: "default",
      rules: [{ tool: "write_state", behavior: "deny", source: "config", sourceMode: "default" }],
    }));
    let hookCalled = false;
    const context = {
      ...createToolContext(root),
      hooks: {
        async beforeToolCall() {
          hookCalled = true;
          return { rejected: false };
        },
      },
    };

    const result = await executor.execute(createToolCall("write_state", {}), context);
    expect(result.isError).toBe(true);
    expect(hookCalled).toBe(false);
  });

  it("returns an error result without running the tool when beforeToolCall rejects", async () => {
    const root = await createTempDir();
    const registry = new ToolRegistry();
    let ran = false;
    registry.register({
      name: "read_state",
      description: "read state",
      inputSchema: { type: "object", properties: {}, required: [] },
      isReadOnly: true,
      isConcurrencySafe: true,
      async run() {
        ran = true;
        return { content: "ran" };
      },
    });
    const executor = new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY));
    const context = {
      ...createToolContext(root),
      hooks: {
        async beforeToolCall() {
          return { rejected: true, reason: "project policy" };
        },
      },
    };

    const result = await executor.execute(createToolCall("read_state", {}), context);
    expect(ran).toBe(false);
    expect(result).toMatchObject({
      isError: true,
      content: "Hook rejected read_state: project policy",
      metadata: {
        hook: { event: "beforeToolCall", rejected: true },
        permission: { behavior: "deny", decisionReason: "hook_rejected" },
      },
    });
  });
});

describe("diff", () => {
  it("renders a minimal unified diff", () => {
    expect(renderUnifiedDiff({ path: "README.md", oldContent: "old line", newContent: "new line" })).toBe(
      ["--- README.md", "+++ README.md", "@@", "-old line", "+new line"].join("\n"),
    );
  });
});

describe("read tracker", () => {
  it("stores and returns read snapshots", () => {
    const tracker = new ReadTracker();
    const snapshot = tracker.rememberRead("./README.md", "hello", 5);

    expect(snapshot.contentHash).toBe(hashContent("hello"));
    expect(tracker.getSnapshot("README.md")).toMatchObject({
      path: "README.md",
      contentHash: hashContent("hello"),
      sizeBytes: 5,
    });
  });
});

describe("read_file", () => {
  it("returns an error when reading a directory", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"));

    const executor = createToolExecutor();

    await expect(
      executor.execute(createToolCall("read_file", { path: "src" }), createToolContext(root)),
    ).resolves.toMatchObject({
      isError: true,
      content: "Path is a directory: src",
    });
  });

  it("truncates large files", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "large.txt"), "a".repeat(MAX_FILE_BYTES + 1), "utf8");

    const executor = createToolExecutor();
    const result = await executor.execute(
      createToolCall("read_file", { path: "large.txt" }),
      createToolContext(root),
    );

    expect(result.content.startsWith("File truncated:")).toBe(true);
    expect(result.metadata).toMatchObject({ truncated: true, sizeBytes: MAX_FILE_BYTES + 1 });
  });
});

describe("edit_file", () => {
  it("edits a file after it has been read and approved", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "hello world", "utf8");
    const executor = createToolExecutor();
    const context = createToolContext(root);

    await executor.execute(createToolCall("read_file", { path: "README.md" }), context);
    const result = await executor.execute(
      createToolCall("edit_file", { path: "README.md", oldString: "world", newString: "AgentLoom" }),
      context,
    );

    expect(result).toMatchObject({
      isError: undefined,
      metadata: { path: "README.md", approvalStatus: "approved" },
    });
    await expect(context.businessContext.workspace.readFile("README.md")).resolves.toBe("hello AgentLoom");
  });

  it("rejects edits before read_file", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "hello world", "utf8");
    const executor = createToolExecutor();

    await expect(
      executor.execute(
        createToolCall("edit_file", { path: "README.md", oldString: "world", newString: "AgentLoom" }),
        createToolContext(root),
      ),
    ).resolves.toMatchObject({
      isError: true,
      content: "File must be read with read_file before edit_file can modify it.",
    });
  });

  it("does not write when the user rejects approval", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "hello world", "utf8");
    const executor = createToolExecutor();
    const context = createToolContext(root, false);

    await executor.execute(createToolCall("read_file", { path: "README.md" }), context);
    const result = await executor.execute(
      createToolCall("edit_file", { path: "README.md", oldString: "world", newString: "AgentLoom" }),
      context,
    );

    expect(result).toMatchObject({
      isError: true,
      metadata: { permission: { behavior: "deny", decisionReason: "user_rejected" } },
    });
    await expect(context.businessContext.workspace.readFile("README.md")).resolves.toBe("hello world");
  });

  it("rejects stale edits", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "hello world", "utf8");
    const executor = createToolExecutor();
    const context = createToolContext(root);

    await executor.execute(createToolCall("read_file", { path: "README.md" }), context);
    await writeFile(path.join(root, "README.md"), "changed by user", "utf8");

    await expect(
      executor.execute(
        createToolCall("edit_file", { path: "README.md", oldString: "user", newString: "AgentLoom" }),
        context,
      ),
    ).resolves.toMatchObject({
      isError: true,
      content: "File changed since it was last read. Please read the file again before editing.",
    });
  });
});

describe("write_file", () => {
  it("creates a new file after approval", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();
    const context = createToolContext(root);

    const result = await executor.execute(
      createToolCall("write_file", { path: "new.txt", content: "hello" }),
      context,
    );

    expect(result).toMatchObject({ metadata: { path: "new.txt", created: true, approvalStatus: "approved" } });
    await expect(context.businessContext.workspace.readFile("new.txt")).resolves.toBe("hello");
  });

  it("requires read_file before overwriting existing files", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "old", "utf8");
    const executor = createToolExecutor();

    await expect(
      executor.execute(createToolCall("write_file", { path: "README.md", content: "new" }), createToolContext(root)),
    ).resolves.toMatchObject({
      isError: true,
      content: "Existing file must be read with read_file before write_file can overwrite it.",
    });
  });
});

describe("acceptEdits permission mode", () => {
  function createAcceptEditsExecutor(): ToolExecutor {
    const registry = createReadToolsRegistry();
    const policy = {
      mode: "acceptEdits" as const,
      rules: [...DEFAULT_PERMISSION_POLICY.rules],
    };
    return new ToolExecutor(registry, new PermissionGate(policy));
  }

  it("skips confirmation and applies edit_file directly", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "hello world", "utf8");
    const executor = createAcceptEditsExecutor();
    const context = createToolContext(root);

    // 先 read 建立 snapshot
    await executor.execute(createToolCall("read_file", { path: "README.md" }), context);

    // acceptEdits 模式下 edit_file 应该直接执行，不需要用户确认
    const result = await executor.execute(
      createToolCall("edit_file", { path: "README.md", oldString: "hello", newString: "hi" }),
      context,
    );

    expect(result.isError).toBeUndefined();
    expect(result.metadata).toMatchObject({ path: "README.md", approvalStatus: "approved" });
    await expect(context.businessContext.workspace.readFile("README.md")).resolves.toBe("hi world");
  });

  it("skips confirmation and applies write_file directly", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "old content", "utf8");
    const executor = createAcceptEditsExecutor();
    const context = createToolContext(root);

    // 先 read 建立 snapshot
    await executor.execute(createToolCall("read_file", { path: "README.md" }), context);

    // acceptEdits 模式下 write_file 覆盖已有文件应该直接执行
    const result = await executor.execute(
      createToolCall("write_file", { path: "README.md", content: "new content" }),
      context,
    );

    expect(result.isError).toBeUndefined();
    expect(result.metadata).toMatchObject({ path: "README.md", created: false, approvalStatus: "approved" });
    await expect(context.businessContext.workspace.readFile("README.md")).resolves.toBe("new content");
  });

  it("still rejects edit_file when file was not read first (safety boundary)", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "hello world", "utf8");
    const executor = createAcceptEditsExecutor();
    const context = createToolContext(root);

    // 没有先 read，acceptEdits 模式下仍然应该拒绝
    const result = await executor.execute(
      createToolCall("edit_file", { path: "README.md", oldString: "hello", newString: "hi" }),
      context,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toBe("File must be read with read_file before edit_file can modify it.");
  });

  it("still rejects edit_file when file changed after read (staleness safety)", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "README.md"), "hello world", "utf8");
    const executor = createAcceptEditsExecutor();
    const context = createToolContext(root);

    // 先 read
    await executor.execute(createToolCall("read_file", { path: "README.md" }), context);

    // read 后文件被外部修改
    await writeFile(path.join(root, "README.md"), "modified externally", "utf8");

    // acceptEdits 模式下仍然应该检测到 stale 并拒绝
    const result = await executor.execute(
      createToolCall("edit_file", { path: "README.md", oldString: "hello", newString: "hi" }),
      context,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toBe("File changed since it was last read. Please read the file again before editing.");
  });

  it("does not auto-allow non-edit tools like bash (scope boundary)", async () => {
    const policy = {
      mode: "acceptEdits" as const,
      rules: [...DEFAULT_PERMISSION_POLICY.rules],
    };
    const gate = new PermissionGate(policy);

    // bash 工具在 acceptEdits 模式下仍然需要确认，acceptEdits 只影响文件编辑工具。
    // 注意：v0.10 起 echo 等只读 bash 命令会自动放行，所以这里用 workspace_write 命令（mkdir）验证
    // scope boundary——acceptEdits 不应自动放行非 edit 的副作用操作。
    expect(gate.checkToolCall({ toolName: "bash", toolInput: { command: "mkdir newdir" }, isReadOnly: false })).toMatchObject({
      behavior: "confirm",
    });
  });
});

describe("list_files", () => {
  it("lists sorted direct children", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "README.md"), "readme", "utf8");

    const executor = createToolExecutor();

    await expect(
      executor.execute(createToolCall("list_files", {}), createToolContext(root)),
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

    const executor = createToolExecutor();
    const result = await executor.execute(createToolCall("list_files", {}), createToolContext(root));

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

    const executor = createToolExecutor();

    await expect(
      executor.execute(createToolCall("glob", { pattern: "**/*.ts" }), createToolContext(root)),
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

    const executor = createToolExecutor();
    const result = await executor.execute(createToolCall("glob", { pattern: "*.ts" }), createToolContext(root));

    expect(result.content.startsWith("Result truncated:")).toBe(true);
    expect(result.metadata).toMatchObject({ matchCount: MAX_GLOB_MATCHES, truncated: true });
  });
});

describe("grep", () => {
  it("returns matching lines with file path and line number", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src", "main.ts"), "alpha\nbeta\nalpha beta", "utf8");

    const executor = createToolExecutor();

    await expect(
      executor.execute(createToolCall("grep", { pattern: "alpha", include: "**/*.ts" }), createToolContext(root)),
    ).resolves.toMatchObject({
      content: ["src/main.ts:1:alpha", "src/main.ts:3:alpha beta"].join("\n"),
      metadata: { pattern: "alpha", include: "**/*.ts", matchCount: 2, truncated: false },
    });
  });

  it("returns an error for invalid regular expressions", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    await expect(
      executor.execute(createToolCall("grep", { pattern: "[" }), createToolContext(root)),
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

    const executor = createToolExecutor();
    const result = await executor.execute(createToolCall("grep", { pattern: "match" }), createToolContext(root));

    expect(result.content.startsWith("Result truncated:")).toBe(true);
    expect(result.metadata).toMatchObject({ matchCount: MAX_GREP_MATCHES, truncated: true });
  });
});

describe("bash", () => {
  // 所有命令统一用 node -e，避免 echo / sleep / ls 等系统命令在不同平台上的行为差异。
  const node = (script: string) => `node -e "${script}"`;

  it("runs a command and captures stdout with exit code 0", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    const result = await executor.execute(
      createToolCall("bash", { command: node("process.stdout.write('hello')") }),
      createToolContext(root),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("hello");
    expect(result.metadata).toMatchObject({ exitCode: 0, timedOut: false, approvalStatus: "approved" });
  });

  it("treats a non-zero exit code as a normal result, not an error", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    const result = await executor.execute(
      createToolCall("bash", { command: node("process.exit(3)") }),
      createToolContext(root),
    );

    // 非零退出是 verify loop 的正常结果，模型需要看到它，因此不能标记为 isError。
    expect(result.isError).toBeUndefined();
    expect(result.metadata).toMatchObject({ exitCode: 3, timedOut: false });
  });

  it("captures stderr output", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    const result = await executor.execute(
      createToolCall("bash", { command: node("process.stderr.write('boom')") }),
      createToolContext(root),
    );

    expect(result.content).toContain("boom");
    expect(result.metadata).toMatchObject({ stderrBytes: 4 });
  });

  it("rejects an empty command", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    await expect(
      executor.execute(createToolCall("bash", { command: "   " }), createToolContext(root)),
    ).resolves.toMatchObject({
      isError: true,
      content: "bash requires a non-empty string command.",
    });
  });

  it("rejects an invalid timeoutMs", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    await expect(
      executor.execute(createToolCall("bash", { command: node("0"), timeoutMs: -1 }), createToolContext(root)),
    ).resolves.toMatchObject({
      isError: true,
      content: "bash timeoutMs must be a positive finite number.",
    });
  });

  it("times out long-running commands and marks the result as an error", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    const result = await executor.execute(
      createToolCall("bash", { command: node("setTimeout(() => {}, 10000)"), timeoutMs: 200 }),
      createToolContext(root),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata).toMatchObject({ timedOut: true });
    expect(result.content).toContain("timed out");
  });

  it("truncates very large output", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    const result = await executor.execute(
      createToolCall("bash", { command: node(`process.stdout.write('x'.repeat(${MAX_BASH_OUTPUT_BYTES + 5000}))`) }),
      createToolContext(root),
    );

    expect(result.metadata).toMatchObject({ stdoutTruncated: true });
    expect(result.content).toContain("truncated");
  });

  it("does not run the command when the user rejects it", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();
    // 用一个会创建文件的命令，确认拒绝后文件不存在，证明 commit 没有被调用。
    const marker = node(`require('fs').writeFileSync('marker.txt', 'x')`);

    const result = await executor.execute(
      createToolCall("bash", { command: marker }),
      createToolContext(root, false),
    );

    expect(result.isError).toBe(true);
    await expect(
      createWorkspace(root).readFile("marker.txt"),
    ).rejects.toThrow();
  });

  it("records the command risk level in metadata", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    const result = await executor.execute(
      createToolCall("bash", { command: node("process.stdout.write('ok')") }),
      createToolContext(root),
    );

    // node -e "..." 不属于已知只读/测试模式，保守归类为 workspace_write
    expect(result.metadata).toMatchObject({ riskLevel: "workspace_write" });
  });

  it("does not expose AGENT_LOOM_* secrets to the command (env allowlist)", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();
    process.env.AGENT_LOOM_API_KEY = "super-secret-test-key";

    try {
      const result = await executor.execute(
        createToolCall("bash", {
          command: node("process.stdout.write(String(process.env.AGENT_LOOM_API_KEY))"),
        }),
        createToolContext(root),
      );

      // 白名单生效：子进程读不到 AGENT_LOOM_API_KEY，打印出 undefined
      expect(result.content).toContain("undefined");
      expect(result.content).not.toContain("super-secret-test-key");
    } finally {
      delete process.env.AGENT_LOOM_API_KEY;
    }
  });

  it("redacts secret-like content in command output", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();

    const result = await executor.execute(
      createToolCall("bash", { command: node("process.stdout.write('token sk-abcdef0123456789')") }),
      createToolContext(root),
    );

    expect(result.content).toContain("sk-***");
    expect(result.content).not.toContain("sk-abcdef0123456789");
    expect(result.metadata).toMatchObject({ stdoutRedacted: true });
  });

  it("shows a risk warning in the approval prompt for network commands", async () => {
    const root = await createTempDir();
    const executor = createToolExecutor();
    // 捕获传给 requestPermission 的 prompt，检查其确认文案带警告。
    let captured: PermissionPrompt | undefined;
    const context: ToolExecutionContext = {
      businessContext: {
        workspace: createWorkspace(root),
        readTracker: new ReadTracker(),
      },
      async requestPermission(prompt) {
        captured = prompt;
        // 拒绝即可，重点是验证提示文案，不需要真的联网执行。
        return { status: "rejected" as const };
      },
    };

    await executor.execute(
      createToolCall("bash", { command: "curl https://example.com" }),
      context,
    );

    expect(captured?.riskLevel).toBe("network_or_external");
    expect(captured?.message).toContain("⚠️");
    expect(captured?.message).toContain("network");
  });
});

function createToolExecutor(): ToolExecutor {
  return new ToolExecutor(createReadToolsRegistry(), new PermissionGate(DEFAULT_PERMISSION_POLICY));
}

function createReadToolsRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(readFileTool);
  registry.register(listFilesTool);
  registry.register(globTool);
  registry.register(grepTool);
  registry.register(editFileTool);
  registry.register(writeFileTool);
  registry.register(bashTool);
  return registry;
}

function createToolContext(root: string, approved = true): ToolExecutionContext {
  return {
    businessContext: {
      workspace: createWorkspace(root),
      readTracker: new ReadTracker(),
    },
    async requestPermission() {
      return { status: approved ? "approved" as const : "rejected" as const };
    },
  };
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
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentloom-tools-"));
  tempDirs.push(dir);
  return dir;
}
