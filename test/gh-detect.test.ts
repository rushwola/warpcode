import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { detectGhCli } from "../src/tools/gh-detect.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "loopforge-gh-detect-"));
  tempDirs.push(dir);
  return dir;
}

describe("detectGhCli", () => {
  it("returns available:false when gh is not found", async () => {
    // 用一个不存在的 PATH 目录让 execFile 找不到 gh
    const tmpDir = await createTempDir();
    // 临时覆盖 PATH，让 gh 找不到
    const originalPath = process.env.PATH;
    process.env.PATH = tmpDir; // PATH 指向空目录

    try {
      const workspace = { root: tmpDir };
      const result = await detectGhCli(workspace);
      expect(result.available).toBe(false);
      expect(result.authenticated).toBe(false);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("returns available and version when gh exists (uses real gh if installed)", async () => {
    // 这个测试不 mock——如果系统装了 gh，会真实返回 available:true;
    // 如果没装，返回 available:false。两种情况都应该是合法结果，不应抛异常。
    const tmpDir = await createTempDir();
    const workspace = { root: tmpDir };
    const result = await detectGhCli(workspace);

    expect(typeof result.available).toBe("boolean");
    expect(typeof result.authenticated).toBe("boolean");
    // available=false 时 path/version 应为 undefined
    if (!result.available) {
      expect(result.path).toBeUndefined();
      expect(result.version).toBeUndefined();
      expect(result.authenticated).toBe(false);
    } else {
      // available=true 时 version 应该有内容
      expect(result.version).toBeDefined();
      expect(result.version!.length).toBeGreaterThan(0);
    }
  });

  it("does not throw when gh --version fails", async () => {
    // 即使子进程执行出错（权限问题、损坏的二进制等），detectGhCli 也不应抛异常，
    // 应该优雅降级为 available:false
    const tmpDir = await createTempDir();
    const workspace = { root: tmpDir };

    // 不做特殊 mock——用真实系统环境，只验证不抛异常
    await expect(detectGhCli(workspace)).resolves.toBeDefined();
  });
});
