/**
 * git 物化层测试（v1.2.2）。
 *
 * 覆盖：
 * - parseRepositorySpec 4 种 URL 格式
 * - cachePathFor 计算
 * - flock 并发安全（同 cachePath 第二次 await 第一次）
 * - URL 分类（auth 模块）
 *
 * 不测真实 clone（CI 不希望拉网络）；materializeGitRef 与 commitsBehind 通过 mock
 * spawn 实现（PR-3 时再扩集成测试）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildAuthEnv, classifyGitUrl } from "../src/references/git-auth.js";
import { cachePathFor, flock, parseRepositorySpec } from "../src/references/git-materialize.js";

describe("parseRepositorySpec (v1.2.2)", () => {
  it("HTTPS 完整 URL", () => {
    expect(parseRepositorySpec("https://github.com/org/repo.git", "main")).toEqual({
      host: "github.com",
      path: "org/repo",
      branch: "main",
    });
  });

  it("HTTPS 无 .git 后缀", () => {
    expect(parseRepositorySpec("https://gitlab.com/group/sub/proj", "develop")).toEqual({
      host: "gitlab.com",
      path: "group/sub/proj",
      branch: "develop",
    });
  });

  it("SSH git@host:path SCP 格式", () => {
    expect(parseRepositorySpec("git@github.com:org/repo.git", "main")).toEqual({
      host: "github.com",
      path: "org/repo",
      branch: "main",
    });
  });

  it("github:owner/repo 简写", () => {
    expect(parseRepositorySpec("github:owner/repo", "main")).toEqual({
      host: "github.com",
      path: "owner/repo",
      branch: "main",
    });
  });

  it("owner/repo 简写（默认 github.com）", () => {
    expect(parseRepositorySpec("owner/repo", "main")).toEqual({
      host: "github.com",
      path: "owner/repo",
      branch: "main",
    });
  });

  it("未知格式返回 error", () => {
    const r = parseRepositorySpec("just-some-string", "main");
    expect("error" in r).toBe(true);
  });

  it("空 URL 返回 error", () => {
    const r = parseRepositorySpec("", "main");
    expect("error" in r).toBe(true);
  });
});

describe("cachePathFor (v1.2.2)", () => {
  it("标准路径计算", () => {
    const p = cachePathFor({ host: "github.com", path: "org/repo", branch: "main" });
    expect(p).toBe(path.join(os.homedir(), ".warpcode", "repos", "github.com", "org/repo@main"));
  });

  it("分支含 / 时 percent-encode", () => {
    const p = cachePathFor({ host: "github.com", path: "org/repo", branch: "feature/auth" });
    expect(p).toContain("org/repo@feature%2Fauth");
  });
});

describe("flock (v1.2.2)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-flock-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("release 后另一个 caller 可立即获取", async () => {
    const target = path.join(tmpDir, "ref");
    const release = await flock(target, 5_000);
    release();
    const release2 = await flock(target, 5_000);
    expect(typeof release2).toBe("function");
    release2();
  });

  it("并发请求串行化（第二个等待第一个释放）", async () => {
    const target = path.join(tmpDir, "ref");
    const release1 = await flock(target, 5_000);
    let secondAcquired = false;
    const p2 = flock(target, 5_000).then((r) => {
      secondAcquired = true;
      r();
    });
    // 立即查 secondAcquired 应为 false（被阻塞）
    expect(secondAcquired).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(secondAcquired).toBe(false);
    release1();
    await p2;
    expect(secondAcquired).toBe(true);
  });
});

describe("classifyGitUrl + buildAuthEnv (v1.2.2)", () => {
  const originalToken = process.env.GIT_TOKEN;
  const originalGH = process.env.GH_TOKEN;

  beforeEach(() => {
    delete process.env.GIT_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterEach(() => {
    if (originalToken !== undefined) process.env.GIT_TOKEN = originalToken;
    if (originalGH !== undefined) process.env.GH_TOKEN = originalGH;
  });

  it("HTTPS URL 分类为 https", () => {
    expect(classifyGitUrl("https://github.com/org/repo.git")).toBe("https");
  });

  it("SSH git@ 分类为 ssh", () => {
    expect(classifyGitUrl("git@github.com:org/repo.git")).toBe("ssh");
  });

  it("github: 简写分类为 other", () => {
    expect(classifyGitUrl("github:org/repo")).toBe("other");
  });

  it("HTTPS + 无 token → buildAuthEnv 返回空", () => {
    expect(buildAuthEnv("https://github.com/org/repo.git")).toEqual({});
  });

  it("HTTPS + GIT_TOKEN → buildAuthEnv 注入 token", () => {
    process.env.GIT_TOKEN = "ghp_test123";
    expect(buildAuthEnv("https://github.com/org/repo.git")).toEqual({
      GIT_TOKEN: "ghp_test123",
      GH_TOKEN: "ghp_test123",
    });
  });

  it("HTTPS + GH_TOKEN（无 GIT_TOKEN）→ buildAuthEnv 注入", () => {
    process.env.GH_TOKEN = "ghp_onlyGH";
    expect(buildAuthEnv("https://github.com/org/repo.git")).toEqual({
      GIT_TOKEN: "ghp_onlyGH",
      GH_TOKEN: "ghp_onlyGH",
    });
  });

  it("SSH URL → buildAuthEnv 返回空（依赖 ~/.ssh）", () => {
    process.env.GIT_TOKEN = "ghp_test123";
    expect(buildAuthEnv("git@github.com:org/repo.git")).toEqual({});
  });
});

// 静音 lint：vi 在只读测试中未使用
void vi;