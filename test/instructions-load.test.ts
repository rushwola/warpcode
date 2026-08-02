import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadProjectInstructions } from "../src/memory/instructions/load.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentloom-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("loadProjectInstructions", () => {
  it("returns null when no instruction files exist", async () => {
    const dir = await makeTempDir();

    const result = await loadProjectInstructions(dir);

    expect(result).toBeNull();
  });

  it("loads a single AGENTS.md file with structured data", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "AGENTS.md"), "Use npm for all commands");

    const result = await loadProjectInstructions(dir);

    expect(result).not.toBeNull();
    expect(result!.instructions).toHaveLength(1);
    expect(result!.instructions[0].scope).toBe("project");
    expect(result!.instructions[0].content).toBe("Use npm for all commands");
    expect(result!.instructions[0].truncated).toBe(false);
    expect(result!.instructions[0].path).toBe(path.join(dir, "AGENTS.md"));
  });

  it("does NOT contain prompt-formatted text (formatting is prompt layer responsibility)", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "AGENTS.md"), "Use npm");

    const result = await loadProjectInstructions(dir);

    // loadProjectInstructions 只返回结构化数据，不拼接 prompt 文本
    // systemPromptSection 字段已不存在
    expect(result).not.toBeNull();
    expect(result!.instructions).toHaveLength(1);
    expect(result!).not.toHaveProperty("systemPromptSection");
  });

  it("marks files over 40KB as truncated", async () => {
    const dir = await makeTempDir();
    const bigContent = "x".repeat(50_000);
    await writeFile(path.join(dir, "AGENTS.md"), bigContent);

    const result = await loadProjectInstructions(dir);

    expect(result).not.toBeNull();
    expect(result!.instructions[0].truncated).toBe(true);
    expect(result!.instructions[0].content.length).toBe(40_000);
  });

  it("skips empty files", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "AGENTS.md"), "   \n\n  ");

    const result = await loadProjectInstructions(dir);

    expect(result).toBeNull();
  });

  it("returns instructions in correct order: project before agentloom", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "AGENTS.md"), "Project");
    await mkdir(path.join(dir, ".agentloom"), { recursive: true });
    await writeFile(path.join(dir, ".agentloom", "AGENTS.md"), "Override");

    const result = await loadProjectInstructions(dir);

    const scopes = result!.instructions.map((i) => i.scope);
    expect(scopes).toEqual(["project", "agentloom"]);
  });

  it("detects conflicts and includes them in result", async () => {
    // 创建临时目录并在全局和项目级写冲突指令
    // 注意：全局文件 ~/.agentloom/AGENTS.md 我们不能在测试中真写用户目录，
    // 这里只验证 load 调用了 detectConflicts 并返回结果——具体冲突逻辑
    // 在 instructions-conflict.test.ts 中测试。
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "AGENTS.md"), "Use npm");

    const result = await loadProjectInstructions(dir);

    expect(result).not.toBeNull();
    expect(Array.isArray(result!.conflicts)).toBe(true);
  });
});
