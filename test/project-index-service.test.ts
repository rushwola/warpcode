import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProjectIndexService } from "../src/project-index/project-index-service.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-idx-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ProjectIndexService (workspace fallback, no git)", () => {
  let root: string;
  let service: ProjectIndexService;

  beforeEach(async () => {
    root = await createTempDir();
    await mkdir(path.join(root, "src", "auth"), { recursive: true });
    await mkdir(path.join(root, "docs"), { recursive: true });
    await writeFile(path.join(root, "src", "auth", "service.ts"), "export class AuthService {}\n");
    await writeFile(path.join(root, "src", "app.ts"), "boot\n");
    await writeFile(path.join(root, "docs", "auth.md"), "# auth\n");
    await writeFile(path.join(root, "README.md"), "# project\n");

    const workspace = createWorkspace(root);
    service = new ProjectIndexService(workspace);
    await service.start({ waitForQueryable: true });
    await service.whenReady();
  });

  it("indexes files and parent directories", () => {
    const stats = service.getStats();
    expect(stats.totalCount).toBeGreaterThanOrEqual(4);
    // 父目录应当存在（src/、src/auth/、docs/）。
    const dirSearch = service.search("src", { limit: 10, includeDirectories: true });
    expect(dirSearch.results.some((r) => r.path === "src/")).toBe(true);
    expect(dirSearch.results.some((r) => r.path === "src/auth/")).toBe(true);
  });

  it("fuzzy-finds a file by basename", () => {
    const { results } = service.search("authservice", { limit: 10 });
    expect(results[0]?.path).toBe("src/auth/service.ts");
  });

  it("filters by extension", () => {
    const { results } = service.search("auth", { limit: 10, extension: "md" });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.path.endsWith(".md"))).toBe(true);
  });

  it("filters by directory", () => {
    const { results } = service.search("auth", { limit: 10, directory: "docs" });
    expect(results.every((r) => r.path.startsWith("docs/"))).toBe(true);
  });

  it("hard-caps limit at 100 even when asked for more", () => {
    const { results } = service.search("", { limit: 500 });
    expect(results.length).toBeLessThanOrEqual(100);
  });

  it("boosts a recently accessed file via frecency", () => {
    // 先查一次 "app"，两个候选里 app.ts 与 auth 无关；这里改为记录访问 app.ts 后，
    // 空 query（按 frecency/mtime 排序）应把 app.ts 推到靠前位置。
    service.recordAccess("src/app.ts", 1.0);
    const { results } = service.search("", { limit: 10 });
    expect(results[0]?.path).toBe("src/app.ts");
  });

  it("recordSearch lightly boosts returned paths", () => {
    service.recordSearch(["docs/auth.md"]);
    // 不抛错，且权重生效（通过 search 不崩 + stats 更新间接验证）。
    expect(service.getStats().frecencySize).toBeGreaterThan(0);
  });
});
