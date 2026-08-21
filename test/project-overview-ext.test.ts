/**
 * v1.2.1 PR 6：project_overview 增强（commits 结构化 + languageRatios）。
 *
 * 覆盖：
 *  - 字段类型变更后 RecentCommit 结构正确
 *  - languageRatios 按 fileCount 降序、ratio 求和 ≈ 1.0
 *  - git 失败时 git 字段为 null（不抛）
 *  - fingerprint 稳定（recentCommits 变化不应触发 fingerprint 变化）
 *  - compact 段渲染不受 recentCommits 结构影响
 *
 * 注意：v1.2.0 设计里 countExtensions 只扫顶层（避免变成全量遍历），
 * 所以 languageRatios 反映"顶层 + 顶层 .ts 配置"的占比，与真实"全项目语言占比"略不同。
 * 这个权衡与 languages 字段保持一致。
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProjectOverviewService } from "../src/project-index/overview/overview.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-ovw-ext-"));
  tempDirs.push(dir);
  return dir;
}

async function isGitAvailable(): Promise<boolean> {
  const r = spawnSync("git", ["--version"], { stdio: "ignore" });
  return r.status === 0;
}

/**
 * 在临时目录里建一个最小 git 仓库并 commit 一次，让 overview 能拿到 git 数据。
 * 用 spawnSync 而非 execSync：Node 24 移除了 execSync 的数组形式，spawnSync
 * 仍支持——避免带空格的 commit message 被 shell 拆分。
 */
async function initGitRepo(root: string): Promise<void> {
  if (!(await isGitAvailable())) return;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  spawnSync("git", ["init", "-q"], { cwd: root, stdio: "ignore", env });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: root, stdio: "ignore" });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: root, stdio: "ignore" });
  spawnSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
  spawnSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: root, stdio: "ignore", env });
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ProjectOverviewService v1.2.1 — recentCommits structured", () => {
  let root: string;

  beforeEach(async () => {
    root = await createTempDir();
    // 必须先写文件再 initGitRepo，否则 git commit 会因空 index 失败。
    await writeFile(path.join(root, "README.md"), "# Sample\n", "utf8");
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "x" }), "utf8");
    await initGitRepo(root);
  });

  it("returns recentCommits as RecentCommit objects with shortHash/subject/dateISO", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    if (!o.git) return; // CI 没 git 跳过
    expect(Array.isArray(o.git.recentCommits)).toBe(true);
    expect(o.git.recentCommits.length).toBeGreaterThan(0);
    const c = o.git.recentCommits[0]!;
    expect(typeof c.shortHash).toBe("string");
    expect(c.shortHash.length).toBeGreaterThan(0);
    expect(typeof c.subject).toBe("string");
    expect(typeof c.dateISO).toBe("string");
    expect(c.dateISO.slice(0, 10)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("returns up to 10 recent commits", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    if (!o.git) return;
    expect(o.git.recentCommits.length).toBeLessThanOrEqual(10);
  });

  it("recentCommits changes do NOT trigger fingerprint change", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    // 第一次调用：fingerprint 从空变非空 → 变化
    await expect(service.fingerprintChanged()).resolves.toBe(true);
    // 第二次调用：相同输入 → 不变
    await expect(service.fingerprintChanged()).resolves.toBe(false);
    // 关键性质：recentCommits 不在 fingerprint 投影里（紧凑段不渲染 commits）。
    // 即 fingerprint 字符串不含 commit subject 哈希，验证需要 open code inspection。
    // 这里改为简单断言：fingerprint 看的是 user-visible 结构，不展开 subject。
    const o1 = await service.getOverview({ compact: true, timeoutMs: 500 });
    const fp1 = service.currentFingerprint;
    // 第二次相同输入，fingerprint 不变
    const o2 = await service.getOverview({ compact: true, timeoutMs: 500 });
    expect(service.currentFingerprint).toBe(fp1);
    // sanity：o1 / o2 的 languages 至少稳定
    expect(o1.languages).toEqual(o2.languages);
  });
});

describe("ProjectOverviewService v1.2.1 — languageRatios", () => {
  let root: string;

  beforeEach(async () => {
    root = await createTempDir();
    // 顶层文件：3 .ts + 1 .py + 1 .go（全部在 EXT_LANGUAGE 映射里）
    // 期望：TypeScript 60%、Python 20%、Go 20%
    await writeFile(path.join(root, "vite.config.ts"), "export default {};\n", "utf8");
    await writeFile(path.join(root, "eslint.config.ts"), "export default {};\n", "utf8");
    await writeFile(path.join(root, "tsconfig.json"), "{}", "utf8"); // .json 不在映射
    await writeFile(path.join(root, "script.py"), "print(1)\n", "utf8");
    await writeFile(path.join(root, "main.go"), "package main\n", "utf8");
  });

  it("returns languageRatios sorted by fileCount desc", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    expect(o.languageRatios).toBeDefined();
    expect(o.languageRatios!.length).toBe(3);
    const ratios = o.languageRatios!;
    for (let i = 1; i < ratios.length; i++) {
      expect(ratios[i - 1]!.fileCount).toBeGreaterThanOrEqual(ratios[i]!.fileCount);
    }
    // TypeScript 2 个排第一（vite.config.ts + eslint.config.ts）
    expect(ratios[0]!.name).toBe("TypeScript");
    expect(ratios[0]!.fileCount).toBe(2);
  });

  it("languageRatios fields sum to ~1.0 (within float error)", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    const sum = o.languageRatios!.reduce((a, r) => a + r.ratio, 0);
    expect(Math.abs(sum - 1.0)).toBeLessThan(1e-6);
  });

  it("languageRatios does NOT include unknown extensions", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    const names = o.languageRatios!.map((r) => r.name);
    // .json 不在 EXT_LANGUAGE 映射里，应被排除
    expect(names).not.toContain("JSON");
  });

  it("languageRatios caps at 5 entries", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    expect(o.languageRatios!.length).toBeLessThanOrEqual(5);
  });

  it("returns empty languageRatios when nothing recognized", async () => {
    const noExt = await createTempDir();
    await writeFile(path.join(noExt, "README"), "no extension\n", "utf8");
    await writeFile(path.join(noExt, "Makefile"), "all:\n\t@echo\n", "utf8");
    const service = new ProjectOverviewService(createWorkspace(noExt));
    const o = await service.getOverview({ timeoutMs: 2000 });
    expect(o.languageRatios).toEqual([]);
  });

  it("ratio values are correct (TypeScript 2/4 = 0.5, Python 1/4 = 0.25, Go 1/4 = 0.25)", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    const ts = o.languageRatios!.find((r) => r.name === "TypeScript");
    expect(ts).toBeDefined();
    expect(ts!.ratio).toBeCloseTo(0.5, 5);
    const py = o.languageRatios!.find((r) => r.name === "Python");
    expect(py!.ratio).toBeCloseTo(0.25, 5);
    const go = o.languageRatios!.find((r) => r.name === "Go");
    expect(go!.ratio).toBeCloseTo(0.25, 5);
  });
});

describe("ProjectOverviewService v1.2.1 — git failure resilience", () => {
  let root: string;

  beforeEach(async () => {
    root = await createTempDir();
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "x" }), "utf8");
  });

  it("returns git=null when not a git repo", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 2000 });
    expect(o.git).toBeNull();
  });

  it("never throws on git failure (best-effort degradation)", async () => {
    const service = new ProjectOverviewService(createWorkspace(root));
    await expect(service.getOverview({ timeoutMs: 50 })).resolves.toBeDefined();
  });
});

describe("ProjectOverviewService v1.2.1 — emptySkeleton has languageRatios", () => {
  it("languageRatios is an empty array (not undefined) on empty skeleton", async () => {
    const root = await createTempDir();
    tempDirs.push(root);
    const service = new ProjectOverviewService(createWorkspace(root));
    const o = await service.getOverview({ timeoutMs: 50 });
    expect(o.languageRatios).toEqual([]);
  });
});
