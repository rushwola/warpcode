import { describe, expect, it } from "vitest";

import { ToolRegistry } from "../src/tools/registry.js";
import { buildStaticSystemPrompt } from "../src/prompt/system-prompt.js";
import type { LoadedProjectInstructions } from "../src/memory/instructions/types.js";
import type { LoadedMemory } from "../src/memory/episodic/types.js";

const TEST_WORKSPACE = "/test/workspace";

describe("buildStaticSystemPrompt", () => {
  it("returns a system message", () => {
    const tools = new ToolRegistry();
    const msg = buildStaticSystemPrompt({ tools, workspaceRoot: TEST_WORKSPACE, projectInstructions: null, memory: null });

    expect(msg.role).toBe("system");
    expect(msg.content).toHaveLength(1);
    expect(msg.content[0].type).toBe("text");
  });

  it("contains LoopForge identity text", () => {
    const tools = new ToolRegistry();
    const msg = buildStaticSystemPrompt({ tools, workspaceRoot: TEST_WORKSPACE, projectInstructions: null, memory: null });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";

    expect(text).toContain("You are LoopForge");
  });

  it("contains workspace root path", () => {
    const tools = new ToolRegistry();
    const msg = buildStaticSystemPrompt({ tools, workspaceRoot: "/home/user/my-project", projectInstructions: null, memory: null });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";

    expect(text).toContain("Workspace root: /home/user/my-project");
  });

  it("does not contain Project Instructions section when no instructions", () => {
    const tools = new ToolRegistry();
    const msg = buildStaticSystemPrompt({ tools, workspaceRoot: TEST_WORKSPACE, projectInstructions: null, memory: null });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";

    expect(text).not.toContain("# Project Instructions");
  });

  it("includes Project Instructions section formatted with header, meta-rule and footer", () => {
    const tools = new ToolRegistry();
    const instructions: LoadedProjectInstructions = {
      instructions: [
        {
          path: "/test/AGENTS.md",
          scope: "project",
          content: "Use npm",
          truncated: false,
        },
      ],
      conflicts: [],
    };

    const msg = buildStaticSystemPrompt({ tools, workspaceRoot: TEST_WORKSPACE, projectInstructions: instructions, memory: null });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";

    // 段标题
    expect(text).toContain("# Project Instructions");
    // 冲突仲裁元规则
    expect(text).toContain("以最后出现的指令为准");
    // 实际内容
    expect(text).toContain("Use npm");
    // 文件段标题（scope + path）
    expect(text).toContain("## Project Instructions");
    expect(text).toContain("/test/AGENTS.md");
    // 末尾遵守提示
    expect(text).toContain("遵守上述项目约定");
  });

  it("includes truncation warning for truncated instruction files", () => {
    const tools = new ToolRegistry();
    const instructions: LoadedProjectInstructions = {
      instructions: [
        {
          path: "/test/big-file.md",
          scope: "project",
          content: "x".repeat(1000),
          truncated: true,
        },
      ],
      conflicts: [],
    };

    const msg = buildStaticSystemPrompt({ tools, workspaceRoot: TEST_WORKSPACE, projectInstructions: instructions, memory: null });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";

    expect(text).toContain("内容已截断");
  });

  it("includes memory after project instructions", () => {
    const tools = new ToolRegistry();
    const projectInstructions: LoadedProjectInstructions = {
      instructions: [
        {
          path: "/test/AGENTS.md",
          scope: "project",
          content: "Project Rule Marker",
          truncated: false,
        },
      ],
      conflicts: [],
    };
    const memory: LoadedMemory = {
      entries: [
        {
          path: "/test/.loopforge/memory/feedback/testing.md",
          type: "feedback",
          slug: "testing",
          createdAt: "2026-07-01T00:00:00Z",
          updatedAt: "2026-07-01T00:00:00Z",
          content: "Memory Marker",
          why: "test",
          truncated: false,
        },
      ],
      totalBytes: 13,
      wasTruncated: false,
      droppedCount: 0,
    };

    const msg = buildStaticSystemPrompt({
      tools,
      workspaceRoot: TEST_WORKSPACE,
      projectInstructions,
      memory,
    });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";

    expect(text).toContain("# Memory");
    expect(text).toContain("Memory Marker");
    expect(text.indexOf("Project Rule Marker")).toBeLessThan(
      text.indexOf("Memory Marker"),
    );
  });

  it("does not include memory when none was loaded", () => {
    const tools = new ToolRegistry();
    const msg = buildStaticSystemPrompt({
      tools,
      workspaceRoot: TEST_WORKSPACE,
      projectInstructions: null,
      memory: null,
    });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";
    expect(text).not.toContain("# Memory");
  });

  it("includes todo education when update_todo tool is registered", () => {
    const tools = new ToolRegistry();
    // 注册一个假的 update_todo 工具
    tools.register({
      name: "update_todo",
      description: "test",
      inputSchema: { type: "object", properties: {}, required: [] },
      isReadOnly: true,
      isConcurrencySafe: false,
      async run() {
        return { content: "ok" };
      },
    });

    const msg = buildStaticSystemPrompt({ tools, workspaceRoot: TEST_WORKSPACE, projectInstructions: null, memory: null });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";

    expect(text).toContain("update_todo");
  });

  it("includes persistent memory education when write_memory is registered", () => {
    const tools = new ToolRegistry();
    // 这里只需验证 prompt 是否根据注册表暴露能力，不会实际执行工具。
    tools.register({
      name: "write_memory",
      description: "test",
      inputSchema: { type: "object", properties: {}, required: [] },
      isReadOnly: false,
      isConcurrencySafe: false,
      async run() {
        return { content: "ok" };
      },
    });

    const msg = buildStaticSystemPrompt({
      tools,
      workspaceRoot: TEST_WORKSPACE,
      projectInstructions: null,
      memory: null,
    });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";

    expect(text).toContain("# Persistent Memory");
    expect(text).toContain("Use write_memory");
    expect(text).toContain("require user confirmation");
  });

  it("does not include persistent memory education when write_memory is unavailable", () => {
    const tools = new ToolRegistry();
    const msg = buildStaticSystemPrompt({
      tools,
      workspaceRoot: TEST_WORKSPACE,
      projectInstructions: null,
      memory: null,
    });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";

    expect(text).not.toContain("# Persistent Memory");
    expect(text).not.toContain("Use write_memory");
  });

  it("generates consistent output for same inputs (cache-friendly)", () => {
    const tools = new ToolRegistry();
    const msg1 = buildStaticSystemPrompt({ tools, workspaceRoot: TEST_WORKSPACE, projectInstructions: null, memory: null });
    const msg2 = buildStaticSystemPrompt({ tools, workspaceRoot: TEST_WORKSPACE, projectInstructions: null, memory: null });

    const text1 = msg1.content[0].type === "text" ? msg1.content[0].text : "";
    const text2 = msg2.content[0].type === "text" ? msg2.content[0].text : "";

    // 不包含时间戳等变量，两次结果相同
    expect(text1).toBe(text2);
  });
});
