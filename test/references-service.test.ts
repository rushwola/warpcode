/**
 * ReferenceService 集成测试（v1.2.2）。
 *
 * 通过 vi.mock 把 git spawn 替换成可控脚本：
 * - 测试不调真实 git / clone 网络
 * - 用临时目录模拟 cachePath 是否存在
 * - 验证：start 列全部、单一失败不阻塞、reloadFromConfig 改 name 清除旧 ref、refreshReference 触发
 */
import fs from "node:fs";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ResolvedReference } from "../src/config/types.js";

// mock child_process.spawn 让 git 命令按测试脚本返回
const mockSpawn = vi.fn();
vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

import { ReferenceService } from "../src/references/reference-service.js";

/**
 * 让 spawn 返回一个 fake child（真正的 EventEmitter，让 on/emit 工作）。
 *
 * - `git clone ...`：第一次返回 exitCode=0（默认）/ 128（cloneFails=true）；同时创建 .git
 * - `git fetch ...`：始终 exitCode=0
 * - `git reset ...`：始终 exitCode=0
 * - `git rev-list ...`：返回 "0\n"（up-to-date）
 */
function setupMockSpawn(opts: { cloneFails?: boolean } = {}) {
  let callCount = 0;
  mockSpawn.mockImplementation((cmd: string, args: string[]) => {
    const a = args ?? [];
    const subcommand = a[0];

    let exitCode = 0;
    let stdout = "";
    let stderr = "";

    if (subcommand === "clone") {
      callCount++;
      if (opts.cloneFails && callCount === 1) {
        exitCode = 128;
        stderr = "fatal: repository not found";
      } else {
        stdout = "Cloning into...";
        const target = a[a.length - 1];
        try {
          fs.mkdirSync(path.join(target, ".git"), { recursive: true });
        } catch { /* ignore */ }
      }
    } else if (subcommand === "fetch") {
      stdout = "";
    } else if (subcommand === "reset") {
      stdout = "";
    } else if (subcommand === "rev-list") {
      stdout = "0\n";
    }

    const stdoutHandlers: Array<(d: Buffer) => void> = [];
    const stderrHandlers: Array<(d: Buffer) => void> = [];
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    child.stdout.on("data", (d: Buffer) => stdoutHandlers.forEach((h) => h(d)));
    child.stderr.on("data", (d: Buffer) => stderrHandlers.forEach((h) => h(d)));
    void stdoutHandlers;
    void stderrHandlers;

    setImmediate(() => {
      if (stdout) child.stdout.emit("data", Buffer.from(stdout, "utf8"));
      if (stderr) child.stderr.emit("data", Buffer.from(stderr, "utf8"));
      child.emit("close", exitCode);
    });

    return child;
  });
}

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-reftest-home-"));
  // mock os.homedir 返回 tmpHome
  vi.spyOn(os, "homedir").mockReturnValue(tmpHome);
  mockSpawn.mockReset();
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function localRef(name: string, pathStr: string, description: string | null = "测试本地"): ResolvedReference {
  return {
    name,
    type: "local",
    path: pathStr,
    description,
    hidden: false,
  };
}

function gitRef(name: string, url: string, branch = "main", description: string | null = "测试 git"): ResolvedReference {
  return {
    name,
    type: "git",
    url,
    branch,
    description,
    hidden: false,
  };
}

describe("ReferenceService (v1.2.2)", () => {
  it("start 后 getAttached 列出全部 reference（status=ready for local 路径存在的）", async () => {
    setupMockSpawn();
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([localRef("sdk", localPath)]);

    const attached = svc.getAttached();
    expect(attached.map((r) => r.name)).toEqual(["sdk"]);
    expect(attached[0].type).toBe("local");
    expect(attached[0].status).toBe("ready");
    expect(attached[0].absDir).toBe(localPath);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("local 路径不存在 → status=error，不阻塞整体启动", async () => {
    setupMockSpawn();
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([localRef("missing", "/does/not/exist")]);

    const attached = svc.getAttached();
    expect(attached[0].status).toMatchObject({ kind: "error" });

    await svc.stop();
  });

  it("git clone 失败（mock） → 该 ref 标 error，其他 ready", async () => {
    setupMockSpawn({ cloneFails: true });
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([
      localRef("sdk", localPath),
      gitRef("broken", "https://github.com/org/broken.git"),
    ]);

    const attached = svc.getAttached();
    const broken = attached.find((r) => r.name === "broken");
    const sdk = attached.find((r) => r.name === "sdk");
    expect(sdk?.status).toBe("ready");
    expect(broken?.status).toMatchObject({ kind: "error" });

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("reloadFromConfig 改 name 后旧 reference 不在列表", async () => {
    setupMockSpawn();
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([localRef("sdk", localPath)]);
    expect(svc.getAttached().map((r) => r.name)).toEqual(["sdk"]);

    await svc.reloadFromConfig([localRef("new-name", localPath)]);
    expect(svc.getAttached().map((r) => r.name)).toEqual(["new-name"]);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("stop 清理 attached 与定时器（缓存保留）", async () => {
    setupMockSpawn();
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([localRef("sdk", localPath)]);
    await svc.stop();
    expect(svc.getAttached()).toEqual([]);
    // localPath 是测试 fixture，本就不应被 svc 删除
    expect(fs.existsSync(localPath)).toBe(true);
    fs.rmdirSync(localPath);
  });

  it("refreshReference(name) 触发 fetch（mock 计数）", async () => {
    setupMockSpawn();
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([gitRef("sdk", "https://github.com/org/sdk.git")]);
    mockSpawn.mockClear();
    await svc.refreshReference("sdk");
    // 至少触发一次 fetch 调用
    const fetchCalls = mockSpawn.mock.calls.filter((c) => c[1]?.[0] === "fetch");
    expect(fetchCalls.length).toBeGreaterThan(0);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("getAbsDirIndex 返回 absDir → name（PermissionGate 用）", async () => {
    setupMockSpawn();
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([localRef("sdk", localPath)]);

    const idx = svc.getAbsDirIndex();
    expect(idx.get(localPath)).toBe("sdk");
    // 物化失败的不入索引
    await svc.start([localRef("broken", "/nope")]);
    const idx2 = svc.getAbsDirIndex();
    expect(idx2.has("/nope")).toBe(false);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("addReference / removeReference", async () => {
    setupMockSpawn();
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([]);
    expect(svc.getAttached()).toEqual([]);

    await svc.addReference(localRef("added", localPath));
    expect(svc.getAttached().map((r) => r.name)).toEqual(["added"]);

    await svc.removeReference("added");
    expect(svc.getAttached()).toEqual([]);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("getStateList 返回 UI 脱敏视图", async () => {
    setupMockSpawn();
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([localRef("sdk", localPath)]);
    const states = svc.getStateList();
    expect(states[0]).toMatchObject({
      name: "sdk",
      type: "local",
      displayPath: localPath,
      description: "测试本地",
      status: "ready",
    });
    await svc.stop();
    fs.rmdirSync(localPath);
  });
});