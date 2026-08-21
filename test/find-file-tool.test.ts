import { describe, expect, it } from "vitest";

import { findFileTool } from "../src/tools/find-file.js";
import type { ProjectIndexSearcher } from "../src/tools/types.js";

function makeSearcher(paths: string[]): ProjectIndexSearcher {
  // 极简内存搜索器：子串匹配，用于测试工具的解析/过滤/输出，不测打分（打分有独立测试）。
  return {
    search(query, options) {
      const limit = options?.limit ?? 20;
      let results = paths
        .filter((p) => (options?.includeDirectories ? true : !p.endsWith("/")))
        .filter((p) => (options?.extension ? p.endsWith(options.extension.startsWith(".") ? options.extension : `.${options.extension}`) : true))
        .filter((p) => (options?.directory ? p.startsWith(options.directory.endsWith("/") ? options.directory : `${options.directory}/`) : true))
        .filter((p) => (query.trim() === "" ? true : p.toLowerCase().includes(query.toLowerCase())))
        .slice(0, limit)
        .map((path) => ({ path, score: 1, positions: [] }));
      return { results, partial: false, readyCount: paths.length, totalCount: paths.length };
    },
    getFrecency: () => 0,  // v1.2.1 新增：测试 fixture 不验证 frecency，全部返 0
  };
}

function ctx(searcher: ProjectIndexSearcher) {
  return {
    workspace: null as never,
    readTracker: null as never,
    projectIndex: searcher,
  };
}

describe("find_file tool", () => {
  const paths = [
    "src/auth/service.ts",
    "src/auth/service.test.ts",
    "src/app.ts",
    "docs/auth.md",
    "src/",
  ];

  it("returns matching paths one per line", async () => {
    const res = await findFileTool.run!({ query: "auth" }, ctx(makeSearcher(paths)));
    expect(res.content).toContain("src/auth/service.ts");
    expect(res.content).toContain("docs/auth.md");
    expect(res.content.split("\n")).not.toContain("src/");
  });

  it("excludes directories by default", async () => {
    const res = await findFileTool.run!({ query: "src" }, ctx(makeSearcher(paths)));
    expect(res.content).not.toContain("src/\n");
  });

  it("includes directories when requested", async () => {
    const res = await findFileTool.run!({ query: "src", includeDirectories: true }, ctx(makeSearcher(paths)));
    expect(res.content).toContain("src/");
  });

  it("filters by extension", async () => {
    const res = await findFileTool.run!({ query: "auth", extension: "md" }, ctx(makeSearcher(paths)));
    expect(res.content).toContain("docs/auth.md");
    expect(res.content).not.toContain("service.ts");
  });

  it("filters by directory", async () => {
    const res = await findFileTool.run!({ query: "auth", directory: "docs" }, ctx(makeSearcher(paths)));
    expect(res.content).toContain("docs/auth.md");
    expect(res.content).not.toContain("src/");
  });

  it("hard-caps limit at 100", async () => {
    const many = Array.from({ length: 250 }, (_, i) => `file-${i}.ts`);
    const res = await findFileTool.run!({ query: "file", limit: 999 }, ctx(makeSearcher(many)));
    expect(res.content.split("\n")).toHaveLength(100);
  });

  it("reports no matches cleanly", async () => {
    const res = await findFileTool.run!({ query: "zzzz" }, ctx(makeSearcher(paths)));
    expect(res.content).toBe("No matching files found.");
    expect(res.metadata).toMatchObject({ matchCount: 0 });
  });

  it("reports partial index status in content and metadata", async () => {
    const searcher: ProjectIndexSearcher = {
      search: () => ({ results: [{ path: "a.ts", score: 1, positions: [] }], partial: true, readyCount: 10, totalCount: 100 }),
      getFrecency: () => 0,
    };
    const res = await findFileTool.run!({ query: "a" }, ctx(searcher));
    expect(res.content).toContain("still building");
    expect(res.metadata).toMatchObject({ partial: true, readyCount: 10, totalEstimate: 100 });
  });

  it("rejects non-string query", async () => {
    await expect(findFileTool.run!({ query: 42 as unknown as string }, ctx(makeSearcher(paths)))).rejects.toThrow();
  });

  it("rejects non-positive limit", async () => {
    await expect(findFileTool.run!({ query: "a", limit: 0 }, ctx(makeSearcher(paths)))).rejects.toThrow();
  });
});
