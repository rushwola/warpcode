import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { discoverInstructionFiles } from "../src/memory/instructions/discover.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "loopforge-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("discoverInstructionFiles", () => {
  describe("basic workspace root discovery", () => {
    it("finds AGENTS.md in workspace root", async () => {
      const dir = await makeTempDir();
      await writeFile(path.join(dir, "AGENTS.md"), "# Test instructions");

      const results = await discoverInstructionFiles(dir);

      const projectFiles = results.filter((r) => r.scope === "project");
      expect(projectFiles).toHaveLength(1);
      expect(projectFiles[0].path).toBe(path.join(dir, "AGENTS.md"));
    });

    it("prefers AGENTS.md over CLAUDE.md when both exist (same directory)", async () => {
      const dir = await makeTempDir();
      await writeFile(path.join(dir, "AGENTS.md"), "# Agents");
      await writeFile(path.join(dir, "CLAUDE.md"), "# Claude");

      const results = await discoverInstructionFiles(dir);

      const projectFiles = results.filter((r) => r.scope === "project");
      expect(projectFiles).toHaveLength(1);
      expect(projectFiles[0].path).toBe(path.join(dir, "AGENTS.md"));
    });

    it("falls back to CLAUDE.md when AGENTS.md does not exist", async () => {
      const dir = await makeTempDir();
      await writeFile(path.join(dir, "CLAUDE.md"), "# Claude");

      const results = await discoverInstructionFiles(dir);

      const projectFiles = results.filter((r) => r.scope === "project");
      expect(projectFiles).toHaveLength(1);
      expect(projectFiles[0].path).toBe(path.join(dir, "CLAUDE.md"));
    });

    it("falls back to .cursorrules", async () => {
      const dir = await makeTempDir();
      await writeFile(path.join(dir, ".cursorrules"), "# Cursor rules");

      const results = await discoverInstructionFiles(dir);

      const projectFiles = results.filter((r) => r.scope === "project");
      expect(projectFiles).toHaveLength(1);
      expect(projectFiles[0].path).toBe(path.join(dir, ".cursorrules"));
    });

    it("returns empty project scope when no instruction files exist", async () => {
      const dir = await makeTempDir();

      const results = await discoverInstructionFiles(dir);

      const projectFiles = results.filter((r) => r.scope === "project");
      expect(projectFiles).toHaveLength(0);
    });
  });

  describe("disabled flag", () => {
    it("returns empty array when disabled is true", async () => {
      const dir = await makeTempDir();
      await writeFile(path.join(dir, "AGENTS.md"), "# Test");

      const results = await discoverInstructionFiles(dir, { disabled: true });

      expect(results).toHaveLength(0);
    });
  });

  describe("loopforge-specific override", () => {
    it("discovers .loopforge/AGENTS.md as loopforge scope, last in order", async () => {
      const dir = await makeTempDir();
      await writeFile(path.join(dir, "AGENTS.md"), "# Project");
      await mkdir(path.join(dir, ".loopforge"), { recursive: true });
      await writeFile(path.join(dir, ".loopforge", "AGENTS.md"), "# Override");

      const results = await discoverInstructionFiles(dir);

      const loopforgeFiles = results.filter((r) => r.scope === "loopforge");
      expect(loopforgeFiles).toHaveLength(1);
      expect(loopforgeFiles[0].path).toBe(path.join(dir, ".loopforge", "AGENTS.md"));
      // loopforge 应该是最后一个（最高优先级）
      expect(results[results.length - 1].scope).toBe("loopforge");
    });
  });

  describe("parent directory traversal", () => {
    it("discovers AGENTS.md in parent directory when workspace root has none", async () => {
      const parent = await makeTempDir();
      await writeFile(path.join(parent, "AGENTS.md"), "# Parent rules");
      const child = path.join(parent, "child");
      await mkdir(child, { recursive: true });

      const results = await discoverInstructionFiles(child);

      const parentFiles = results.filter((r) => r.scope === "parent");
      expect(parentFiles.length).toBeGreaterThanOrEqual(1);
      expect(parentFiles[0].path).toBe(path.join(parent, "AGENTS.md"));
    });

    it("includes both parent and project files when both exist", async () => {
      const parent = await makeTempDir();
      await writeFile(path.join(parent, "AGENTS.md"), "# Parent");
      const child = path.join(parent, "child");
      await mkdir(child, { recursive: true });
      await writeFile(path.join(child, "AGENTS.md"), "# Child");

      const results = await discoverInstructionFiles(child);

      const parentFiles = results.filter((r) => r.scope === "parent");
      const projectFiles = results.filter((r) => r.scope === "project");
      expect(parentFiles).toHaveLength(1);
      expect(projectFiles).toHaveLength(1);
      // parent 应该在 project 前面
      const parentIdx = results.findIndex((r) => r.scope === "parent");
      const projectIdx = results.findIndex((r) => r.scope === "project");
      expect(parentIdx).toBeLessThan(projectIdx);
    });
  });
});
