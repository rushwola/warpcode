import { describe, expect, it } from "vitest";

import { FileIndex } from "../src/project-index/file-index/index.js";
import type { IndexedPath } from "../src/project-index/file-index/types.js";

function files(paths: string[]): IndexedPath[] {
  return paths.map((p) => ({ path: p, isDirectory: false }));
}

describe("FileIndex scoring", () => {
  it("ranks a basename match above a directory-prefix match", () => {
    const idx = new FileIndex();
    idx.loadFromFileList(files([
      "src/auth/service.ts",
      "src/other/auth-service.ts",
      "docs/auth.md",
    ]));

    const { results } = idx.search("authservice", 10);
    expect(results.length).toBeGreaterThan(0);
    // 两个都含 "auth" 和 "service"，但 auth-service.ts 里它们相邻（consecutive bonus），
    // 且都在 basename 内，应排第一。
    expect(results[0]!.path).toBe("src/other/auth-service.ts");
  });

  it("applies smart-case: lowercase query is case-insensitive", () => {
    const idx = new FileIndex();
    idx.loadFromFileList(files(["src/AuthService.ts"]));
    const { results } = idx.search("authservice", 10);
    expect(results.map((r) => r.path)).toContain("src/AuthService.ts");
  });

  it("uppercase query is case-sensitive", () => {
    const idx = new FileIndex();
    idx.loadFromFileList(files(["src/AuthService.ts", "src/authservice.ts"]));
    const { results } = idx.search("AS", 10);
    // 只有 AuthService 里有大写 A 紧接大写 S（驼峰）。authservice.ts 全小写不匹配大写查询。
    expect(results.every((r) => r.path.includes("AuthService"))).toBe(true);
  });

  it("penalizes test files so production files rank higher on equal match", () => {
    const idx = new FileIndex();
    idx.loadFromFileList(files(["src/button.tsx", "src/button.test.tsx"]));
    const { results } = idx.search("button", 10);
    expect(results[0]!.path).toBe("src/button.tsx");
  });

  it("returns positions for highlight", () => {
    const idx = new FileIndex();
    idx.loadFromFileList(files(["src/auth.ts"]));
    const { results } = idx.search("auth", 10);
    expect(results[0]!.positions.length).toBe(4);
    expect(results[0]!.positions).toEqual([4, 5, 6, 7]);
  });

  it("respects limit and never returns more", () => {
    const idx = new FileIndex();
    idx.loadFromFileList(files(Array.from({ length: 50 }, (_, i) => `file-${i}.ts`)));
    const { results } = idx.search("file", 5);
    expect(results).toHaveLength(5);
  });

  it("excludes directories by default", () => {
    const idx = new FileIndex();
    idx.loadFromFileList([
      { path: "src/", isDirectory: true },
      { path: "src/app.ts", isDirectory: false },
    ]);
    const { results } = idx.search("src", 10);
    expect(results.some((r) => r.path === "src/")).toBe(false);
  });

  it("includes directories when requested", () => {
    const idx = new FileIndex();
    idx.loadFromFileList([
      { path: "src/", isDirectory: true },
      { path: "src/app.ts", isDirectory: false },
    ]);
    const { results } = idx.search("src", 10, { includeDirectories: true });
    expect(results.some((r) => r.path === "src/")).toBe(true);
  });

  it("deduplicates paths on load", () => {
    const idx = new FileIndex();
    idx.loadFromFileList(files(["a.ts", "a.ts", "b.ts"]));
    expect(idx.totalCount).toBe(2);
  });

  it("returns no results when query characters are absent (bitmap reject)", () => {
    const idx = new FileIndex();
    idx.loadFromFileList(files(["aaaaa.ts", "bbbbb.ts"]));
    const { results } = idx.search("z", 10);
    expect(results).toHaveLength(0);
  });

  it("marks results partial during async build and complete afterwards", async () => {
    const idx = new FileIndex();
    const handle = idx.loadFromFileListAsync(files(["src/a.ts", "src/b.ts"]));
    await handle.queryable;
    // queryable 后至少能查到部分结果。
    expect(idx.ready).toBeGreaterThan(0);
    await handle.done;
    expect(idx.ready).toBe(2);
  });
});
