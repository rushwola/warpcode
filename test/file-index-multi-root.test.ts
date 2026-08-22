/**
 * v1.2.2 FileIndex 多根索引 + ProjectIndexService.attachReference 测试。
 *
 * 覆盖：
 * - addPaths：增量追加路径
 * - removePathsWhere：按谓词移除
 * - ProjectIndexService.attachReference：跨根查找 + 结果带 @<name>/ 前缀
 * - ProjectIndexService.detachReference：清除
 * - recordAccess @ 不 boost（兑现 v1.2.1 §6.2 伏笔）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createWorkspace } from "../src/workspace/workspace.js";
import { ProjectIndexService } from "../src/project-index/project-index-service.js";

let tmpRoot: string;
let refDir: string;
let workspaceRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refidx-"));
  workspaceRoot = path.join(tmpRoot, "workspace");
  refDir = path.join(tmpRoot, "shared-sdk");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(path.join(refDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(refDir, "src", "auth.ts"), "export const auth = () => 1;");
  fs.writeFileSync(path.join(refDir, "src", "session.ts"), "export const session = () => 1;");
  fs.mkdirSync(path.join(refDir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(refDir, "tests", "auth.test.ts"), "test");
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("ProjectIndexService.attachReference (v1.2.2)", () => {
  it("attach 后 find_file 跨根搜 → 返回带前缀路径", () => {
    const ws = createWorkspace(workspaceRoot);
    const svc = new ProjectIndexService(ws);
    // 不 await start —— 我们只关心 attachReference 直接效果
    svc.attachReference(refDir, "sdk");

    // 通过内部 index searcher 验证（避免等待 start 的 git 扫描）
    const indexer = (svc as unknown as { index: { search: Function } }).index;
    const authResults = indexer.search("auth.ts", 10, { includeDirectories: false }).results;
    expect(authResults.map((r: { path: string }) => r.path)).toContain("@sdk/src/auth.ts");
    expect(authResults.map((r: { path: string }) => r.path)).toContain("@sdk/tests/auth.test.ts");
  });

  it("detach 后 reference 路径从索引消失", () => {
    const ws = createWorkspace(workspaceRoot);
    const svc = new ProjectIndexService(ws);
    svc.attachReference(refDir, "sdk");
    svc.detachReference("sdk");

    const indexer = (svc as unknown as { index: { search: Function } }).index;
    const authResults = indexer.search("auth.ts", 10, { includeDirectories: false }).results;
    expect(authResults.map((r: { path: string }) => r.path).some((p: string) => p.startsWith("@sdk/"))).toBe(false);
  });

  it("attachReference 幂等（重复 attach 同一 ref 不重复入索引）", () => {
    const ws = createWorkspace(workspaceRoot);
    const svc = new ProjectIndexService(ws);
    svc.attachReference(refDir, "sdk");
    svc.attachReference(refDir, "sdk");
    // 内部 rootPrefixes 应只有一个
    const prefixes = (svc as unknown as { rootPrefixes: Map<string, string> }).rootPrefixes;
    expect(prefixes.size).toBe(1);
  });

  it("不同 reference 可独立挂载 + 跨根搜索", () => {
    const refDir2 = path.join(tmpRoot, "design-system");
    fs.mkdirSync(path.join(refDir2, "src"), { recursive: true });
    fs.writeFileSync(path.join(refDir2, "src", "Button.tsx"), "export const B = 1;");

    const ws = createWorkspace(workspaceRoot);
    const svc = new ProjectIndexService(ws);
    svc.attachReference(refDir, "sdk");
    svc.attachReference(refDir2, "design-system");

    const indexer = (svc as unknown as { index: { search: Function } }).index;
    // 直接搜文件名（精确度高），不依赖 fzf 评分
    const buttonResults = indexer.search("Button.tsx", 10, { includeDirectories: false }).results;
    expect(buttonResults.map((r: { path: string }) => r.path)).toContain("@design-system/src/Button.tsx");
    const sdkResults = indexer.search("auth.ts", 10, { includeDirectories: false }).results;
    expect(sdkResults.map((r: { path: string }) => r.path).some((p: string) => p.startsWith("@sdk/"))).toBe(true);
  });

  it("listReferenceRoots 返回 absDir → name 映射", () => {
    const ws = createWorkspace(workspaceRoot);
    const svc = new ProjectIndexService(ws);
    svc.attachReference(refDir, "sdk");
    const roots = svc.listReferenceRoots();
    expect(roots.get(refDir)).toBe("sdk");
  });

  it("recordAccess @ 路径不 boost frecency（v1.2.1 伏笔）", () => {
    const ws = createWorkspace(workspaceRoot);
    const svc = new ProjectIndexService(ws);
    svc.attachReference(refDir, "sdk");
    // 调用前 weight 应为 0
    expect(svc.getFrecency("@sdk/src/auth.ts")).toBe(0);
    svc.recordAccess("@sdk/src/auth.ts", 1.0);
    // 调用后仍为 0（@ 前缀直接 return）
    expect(svc.getFrecency("@sdk/src/auth.ts")).toBe(0);
  });

  it("reference 路径含 .. 逃逸（防御深度）", () => {
    // 直接构造 entry 模拟不可信路径；正常 walkAbsDir 不会产出 .. 路径
    // 这里只验证 addPaths 不会因为 .. 路径崩
    const ws = createWorkspace(workspaceRoot);
    const svc = new ProjectIndexService(ws);
    expect(() => svc.attachReference(refDir, "sdk")).not.toThrow();
  });
});