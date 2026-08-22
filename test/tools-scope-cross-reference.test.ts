/**
 * v1.2.2 list_files / glob / grep 的 scope 字段行为测试。
 *
 * 覆盖范围：
 * - scope="workspace"（缺省）：原行为不变（v0.3 / v1.2.1 已有测试在 tools.test.ts / grep-largefile.test.ts）
 * - scope="all"：跨 workspace + 所有已 attach reference，reference 命中以 `@<name>/` 前缀返回
 * - scope="reference:<name>"：只搜指定 reference
 * - scope="reference:unknown"：抛 clear error（不静默 fallback）
 * - 无 reference attach + scope="all"：退化为 workspace-only
 * - 无 reference attach + scope="reference:<name>"：抛 unknown reference
 * - read_file 接 @-前缀路径：scope 跨根找到 @sdk/src/auth.ts 后能直接 read
 *
 * 测试策略：所有三个工具用同一个临时目录布局（workspace 内有 auth.ts/sdk.ts 两个文件；
 * 构造一个 reference 根目录，里面也有同名文件），同时验证：
 *  1. 跨根时同 path 不会撞（reference 命中带 `@<name>/` 前缀）
 *  2. 三种 scope 形态下输出行数 / 前缀 / 内容正确
 *  3. metadata.scope 字段反映用户传入
 *
 * grep 测试用 setEngineForTests(new StreamEngine()) 固定走 js-stream——不依赖本机是否有 rg，
 * 与 v1.2.0 hotfix 测试同形态。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { globTool } from "../src/tools/glob.js";
import { grepTool, setEngineForTests, resetEngineCache } from "../src/tools/grep.js";
import { listFilesTool } from "../src/tools/list-files.js";
import { readFileTool } from "../src/tools/read-file.js";
import { ReadTracker } from "../src/tools/read-tracker.js";
import { StreamEngine } from "../src/tools/grep-engine.js";
import { createWorkspace } from "../src/workspace/workspace.js";
import type { Workspace } from "../src/workspace/types.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-scope-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

beforeEach(() => {
  // grep 强制走 js-stream，不依赖本机 rg
  setEngineForTests(new StreamEngine());
  resetEngineCache();
});

/**
 * 构造 "workspace + 1 个 reference" 的测试环境。
 *
 * workspace 内有 auth.ts（内容 "workspace auth"）和 src/sdk.ts（内容 "workspace sdk"）。
 * reference "sdk" 根目录里有 auth.ts（内容 "sdk auth"）和 types.ts（内容 "sdk types"）。
 *
 * 用 grep pattern "auth" 时跨根会同时命中 workspace/auth.ts 和 @sdk/auth.ts——可以验证前缀正确。
 */
async function setupWorkspaceWithRef(): Promise<{ workspaceRoot: string; refDir: string }> {
  const workspaceRoot = await createTempDir();
  const refDir = await createTempDir();

  // workspace 内容
  await writeFile(path.join(workspaceRoot, "auth.ts"), "workspace auth\n", "utf8");
  await mkdir(path.join(workspaceRoot, "src"), { recursive: true });
  await writeFile(path.join(workspaceRoot, "src", "sdk.ts"), "workspace sdk\n", "utf8");

  // reference "sdk" 内容
  await writeFile(path.join(refDir, "auth.ts"), "sdk auth\n", "utf8");
  await writeFile(path.join(refDir, "types.ts"), "sdk types\n", "utf8");

  return { workspaceRoot, refDir };
}

function makeContext(root: string): { workspace: Workspace; readTracker: ReadTracker } {
  return { workspace: createWorkspace(root), readTracker: new ReadTracker() };
}

describe("list_files scope 字段 (v1.2.2)", () => {
  it("scope 缺省 → 只列 workspace（v0.3 行为不变）", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await listFilesTool.run!({}, ctx);

    // 只有 workspace 内容
    expect(result.content).toContain("auth.ts");
    expect(result.content).toContain("src");
    // reference 内容不应该出现
    expect(result.content).not.toContain("@sdk");
    expect(result.content).not.toContain("types.ts");
    expect(result.metadata).toMatchObject({ scope: "workspace" });
  });

  it("scope=\"workspace\" 显式 → 等同缺省", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await listFilesTool.run!({ scope: "workspace" }, ctx);

    expect(result.content).toContain("auth.ts");
    expect(result.content).not.toContain("@sdk");
    expect(result.metadata).toMatchObject({ scope: "workspace" });
  });

  it("scope=\"all\" → workspace + reference 两段都列出，reference 带 @sdk/ 前缀", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await listFilesTool.run!({ scope: "all" }, ctx);

    // workspace 段：auth.ts / src（不带前缀）
    expect(result.content).toContain("auth.ts");
    expect(result.content).toContain("src");
    // reference 段：@sdk/auth.ts / @sdk/types.ts
    expect(result.content).toContain("# @sdk");
    expect(result.content).toContain("@sdk/auth.ts");
    expect(result.content).toContain("@sdk/types.ts");
    // 多段时输出包含段标题
    expect(result.content).toContain("# workspace");
    expect(result.metadata).toMatchObject({ scope: "all", segmentCount: 2 });
  });

  it("scope=\"reference:sdk\" → 只列 sdk 根目录，路径带 @sdk/ 前缀", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await listFilesTool.run!({ scope: "reference:sdk" }, ctx);

    // 单段（reference），不需要 "# @sdk" 标题（segments.length === 1）
    expect(result.content).not.toContain("# @sdk");
    expect(result.content).toContain("@sdk/auth.ts");
    expect(result.content).toContain("@sdk/types.ts");
    // workspace 内容不出现——但要注意 "@sdk/auth.ts" 字面含 "auth.ts"，
    // 所以严格用行匹配（workspace 的 "auth.ts" 单独占一行，前面是 "[file] "）
    expect(result.content).not.toMatch(/\[file\] auth\.ts\b/);
    expect(result.metadata).toMatchObject({ scope: "reference:sdk" });
  });

  it("scope=\"reference:unknown\" → 抛 clear error（不静默）", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    await expect(
      listFilesTool.run!({ scope: "reference:unknown" }, ctx),
    ).rejects.toThrow(/unknown reference "unknown"/);
  });

  it("scope=\"all\" 无 reference attach → 退化为 workspace-only", async () => {
    const { workspaceRoot } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    // 不调 setReferenceRoots——保持空 Map

    const result = await listFilesTool.run!({ scope: "all" }, ctx);

    expect(result.content).toContain("auth.ts");
    expect(result.content).not.toContain("@");
    expect(result.metadata).toMatchObject({ scope: "all", segmentCount: 1 });
  });

  it("非法 scope 值 → 抛 clear error", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    await expect(
      listFilesTool.run!({ scope: "global" }, ctx),
    ).rejects.toThrow(/scope must be/);

    await expect(
      listFilesTool.run!({ scope: "reference:" }, ctx),
    ).rejects.toThrow(/must include a reference name/);
  });

  it("scope=\"reference:sdk\" + path 限定子目录 → reference 内子目录列出", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    await mkdir(path.join(refDir, "src"), { recursive: true });
    await writeFile(path.join(refDir, "src", "helper.ts"), "sdk helper\n", "utf8");
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await listFilesTool.run!(
      { scope: "reference:sdk", path: "src" },
      ctx,
    );

    expect(result.content).toContain("@sdk/src/helper.ts");
    // 根目录的 types.ts / auth.ts 不应出现（因为 path="src" 限定）
    expect(result.content).not.toContain("@sdk/types.ts");
    expect(result.content).not.toContain("@sdk/auth.ts");
  });
});

describe("glob scope 字段 (v1.2.2)", () => {
  it("scope 缺省 → 只搜 workspace", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await globTool.run!({ pattern: "**/*.ts" }, ctx);

    expect(result.content).toContain("auth.ts");
    expect(result.content).toContain("src/sdk.ts");
    expect(result.content).not.toContain("@sdk");
    expect(result.metadata).toMatchObject({ scope: "workspace" });
  });

  it("scope=\"all\" → 跨 workspace + reference，reference 命中带前缀", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await globTool.run!({ pattern: "**/*.ts", scope: "all" }, ctx);

    // workspace 命中（无前缀）
    const lines = result.content.split("\n");
    expect(lines).toContain("auth.ts");
    expect(lines).toContain("src/sdk.ts");
    // reference 命中（带前缀）
    expect(lines).toContain("@sdk/auth.ts");
    expect(lines).toContain("@sdk/types.ts");
    expect(result.metadata).toMatchObject({ scope: "all" });
  });

  it("scope=\"reference:sdk\" → 只搜 reference 根", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await globTool.run!(
      { pattern: "**/*.ts", scope: "reference:sdk" },
      ctx,
    );

    const lines = result.content.split("\n");
    expect(lines).toContain("@sdk/auth.ts");
    expect(lines).toContain("@sdk/types.ts");
    // workspace 命中不出现
    expect(lines).not.toContain("auth.ts");
    expect(lines).not.toContain("src/sdk.ts");
    expect(result.metadata).toMatchObject({ scope: "reference:sdk" });
  });

  it("scope=\"reference:unknown\" → 抛 clear error", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    await expect(
      globTool.run!({ pattern: "**/*.ts", scope: "reference:ghost" }, ctx),
    ).rejects.toThrow(/unknown reference "ghost"/);
  });

  it("workspace 与 reference 同名 pattern 互不串台（带前缀清晰区分）", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await globTool.run!({ pattern: "auth.ts", scope: "all" }, ctx);

    const lines = result.content.split("\n");
    // 两条命中：workspace 的 auth.ts + @sdk/auth.ts
    expect(lines).toContain("auth.ts");
    expect(lines).toContain("@sdk/auth.ts");
    expect(lines).toHaveLength(2);
  });
});

describe("grep scope 字段 (v1.2.2)", () => {
  it("scope 缺省 → 只搜 workspace（v1.2.0/1.2.1 行为不变）", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await grepTool.run!({ pattern: "auth" }, ctx);

    expect(result.content).toContain("auth.ts:1:workspace auth");
    expect(result.content).not.toContain("@sdk");
    expect(result.metadata).toMatchObject({ scope: "workspace" });
  });

  it("scope=\"all\" → workspace + reference 跨根匹配，reference 命中带前缀", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await grepTool.run!({ pattern: "auth", scope: "all" }, ctx);

    // workspace 命中（无前缀）+ reference 命中（带前缀）
    expect(result.content).toContain("auth.ts:1:workspace auth");
    expect(result.content).toContain("@sdk/auth.ts:1:sdk auth");
    // 没有 types.ts 命中（不含 "auth"）
    expect(result.content).not.toContain("types.ts");
    expect(result.metadata).toMatchObject({ scope: "all", rootCount: 2 });
  });

  it("scope=\"reference:sdk\" → 只搜 reference，命中全部带 @sdk/ 前缀", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await grepTool.run!(
      { pattern: "auth", scope: "reference:sdk" },
      ctx,
    );

    expect(result.content).toContain("@sdk/auth.ts:1:sdk auth");
    // workspace 命中不应出现
    expect(result.content).not.toContain("workspace auth");
    expect(result.content).not.toMatch(/^auth\.ts:/m); // 不带前缀的 auth.ts 命中
    expect(result.metadata).toMatchObject({ scope: "reference:sdk", rootCount: 1 });
  });

  it("scope=\"reference:unknown\" → 抛 clear error", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    await expect(
      grepTool.run!({ pattern: "auth", scope: "reference:ghost" }, ctx),
    ).rejects.toThrow(/unknown reference "ghost"/);
  });

  it("scope=\"all\" 跨根 fileCount 累加正确", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await grepTool.run!({ pattern: ".", scope: "all" }, ctx);

    // "." 匹配任意一行——workspace 2 文件 + reference 2 文件 = 4 命中
    expect(result.metadata?.matchCount).toBe(4);
    expect(result.metadata?.rootCount).toBe(2);
  });

  it("scope=\"all\" 无 reference attach → 退化为 workspace-only", async () => {
    const { workspaceRoot } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);

    const result = await grepTool.run!({ pattern: "auth", scope: "all" }, ctx);

    expect(result.content).toContain("workspace auth");
    expect(result.content).not.toContain("@sdk");
    expect(result.metadata).toMatchObject({ rootCount: 1 });
  });

  it("scope=\"all\" 跨根无匹配 → No matches found（不报错）", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    const result = await grepTool.run!({ pattern: "DOES_NOT_EXIST", scope: "all" }, ctx);

    expect(result.content).toContain("No matches found");
    expect(result.metadata).toMatchObject({ matchCount: 0 });
  });
});

describe("scope 跨根 + read_file 端到端 (v1.2.2)", () => {
  it("scope=all 返回的 @sdk/auth.ts → read_file(\"@sdk/auth.ts\") 能直接读", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    // 1) scope="all" 找到两条 auth.ts：workspace 的 + reference 的
    const grepResult = await grepTool.run!({ pattern: "auth", scope: "all" }, ctx);
    expect(grepResult.content).toContain("@sdk/auth.ts:1:sdk auth");

    // 2) 模型拿到 @sdk/auth.ts 后直接 read_file——验证 end-to-end 流跑通
    const readResult = await readFileTool.run!({ path: "@sdk/auth.ts" }, ctx);
    expect(readResult.content).toBe("sdk auth\n");
    expect(readResult.metadata).toMatchObject({ path: "@sdk/auth.ts", truncated: false });
  });

  it("scope=all 找到的 @ref 路径也能直接 list_files 进去（子目录探索）", async () => {
    const { workspaceRoot, refDir } = await setupWorkspaceWithRef();
    await mkdir(path.join(refDir, "src"), { recursive: true });
    await writeFile(path.join(refDir, "src", "nested.ts"), "sdk nested\n", "utf8");
    const ctx = makeContext(workspaceRoot);
    ctx.workspace.setReferenceRoots?.(new Map([["sdk", refDir]]));

    // 用 scope="reference:sdk" + path 限定子目录，验证 list_files 端到端能进 reference 子目录
    const result = await listFilesTool.run!(
      { scope: "reference:sdk", path: "src" },
      ctx,
    );
    expect(result.content).toContain("@sdk/src/nested.ts");
  });
});
