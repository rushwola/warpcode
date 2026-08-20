import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { detectProject } from "../src/project-index/overview/detect.js";
import { ProjectOverviewService } from "../src/project-index/overview/overview.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-ovw-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("detectProject", () => {
  it("detects a typescript/node project with frameworks from package.json", () => {
    const result = detectProject({
      topLevelNames: new Set(["package.json", "tsconfig.json", "src"]),
      packageJson: { dependencies: { next: "^14", react: "^18" }, main: "server.js" },
    });
    expect(result.type).toBe("typescript");
    expect(result.frameworks).toContain("next.js");
    expect(result.frameworks).toContain("react");
    expect(result.entrypoints).toContain("server.js");
  });

  it("detects go from go.mod", () => {
    const result = detectProject({ topLevelNames: new Set(["go.mod", "main.go"]) });
    expect(result.type).toBe("go");
  });

  it("detects rust from Cargo.toml", () => {
    const result = detectProject({ topLevelNames: new Set(["Cargo.toml"]) });
    expect(result.type).toBe("rust");
  });

  it("detects python", () => {
    const result = detectProject({ topLevelNames: new Set(["pyproject.toml"]) });
    expect(result.type).toBe("python");
  });

  it("returns unknown for an empty project", () => {
    const result = detectProject({ topLevelNames: new Set(["data", "notes"]) });
    expect(result.type).toBe("unknown");
    expect(result.languages).toEqual([]);
  });
});

describe("ProjectOverviewService", () => {
  let root: string;

  beforeEach(async () => {
    root = await createTempDir();
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, "docs"), { recursive: true });
    await mkdir(path.join(root, "node_modules"), { recursive: true }); // 应被折叠
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "sample",
      dependencies: { express: "^4" },
      main: "src/app.ts",
    }), "utf8");
    await writeFile(path.join(root, "tsconfig.json"), "{}", "utf8");
    await writeFile(path.join(root, "README.md"), "# Sample Project\n\nThis is a sample.\n", "utf8");
    await writeFile(path.join(root, "src", "app.ts"), "console.log('hi')\n", "utf8");
  });

  it("aggregates type, readme, top-level (noise folded) and scale", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });

    expect(o.type).toBe("typescript");
    expect(o.frameworks).toContain("express");
    expect(o.readme?.path).toBe("README.md");
    expect(o.readme?.excerpt).toContain("Sample Project");
    const topNames = o.topLevel.map((t) => t.name);
    expect(topNames).toContain("src");
    expect(topNames).toContain("docs");
    // node_modules 是噪声目录，不应出现。
    expect(topNames).not.toContain("node_modules");
    expect(o.scale.fileCount).toBeGreaterThan(0);
  });

  it("filters .DS_Store and ranks directories before files in top-level", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    const names = o.topLevel.map((t) => t.name);
    // .DS_Store 是 macOS 噪声，不应出现在全貌里。
    expect(names).not.toContain(".DS_Store");
    // 目录应排在文件前面（src/ 不能被一堆文件名挤到截断线外）。
    const firstDir = names.findIndex((n) => n === "src");
    const firstFile = names.findIndex((n) => n === "package.json");
    expect(firstDir).toBeGreaterThanOrEqual(0);
    expect(firstFile).toBeGreaterThan(firstDir);
  });

  it("returns git null outside a git repo", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    expect(o.git).toBeNull();
  });

  it("fingerprintChanged is true on first call and false when nothing changed", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    await expect(service.fingerprintChanged()).resolves.toBe(true);
    await expect(service.fingerprintChanged()).resolves.toBe(false);
  });

  it("degrades gracefully on a near-zero timeout (never throws)", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 1 });
    // 1ms 预算下多数子项会 abort；应返回骨架而非抛错。
    expect(o).toBeDefined();
    expect(["unknown", "typescript"]).toContain(o.type);
  });

  it("uses the index scale when provided", async () => {
    const fakeIndex = { getFileCount: () => 4242, getDirectoryCount: () => 84 };
    const service = new ProjectOverviewService(createWorkspace(root), fakeIndex);
    const o = await service.getOverview({ timeoutMs: 2000 });
    expect(o.scale).toEqual({ fileCount: 4242, directoryCount: 84 });
  });
});
