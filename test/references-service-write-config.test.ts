/**
 * v1.2.2 架构测试：ReferenceNavigationService 内部完整链路（PR-5 bugfix）。
 *
 * 验证：
 * 1. addReference 内部同时完成"读 config → 写 jsonc → 物化 → 通知"
 * 2. config 错误抛出 ReferenceConfigError（不向 host 泄漏底层 schema 错误）
 * 3. runtime-host 不再直接 import config facade（架构契约）
 * 4. removeReference 同步移除 config + 内存
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSpawn = vi.fn();
vi.mock("node:child_process", () => ({ spawn: (...args: unknown[]) => mockSpawn(...args) }));

import { createReferenceNavigationService, ReferenceConfigError } from "../src/runtime/reference-navigation.js";
import { loadConfig } from "../src/config/loader.js";

let tmpHome: string;
let tmpCwd: string;
const originalModel = process.env.WARPCODE_MODEL;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refsvc-wc-home-"));
  tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refsvc-wc-cwd-"));
  vi.spyOn(os, "homedir").mockReturnValue(tmpHome);
  mockSpawn.mockReset();
  setupMockSpawn();
  delete process.env.WARPCODE_MODEL;
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpCwd, { recursive: true, force: true });
  vi.restoreAllMocks();
  if (originalModel !== undefined) process.env.WARPCODE_MODEL = originalModel;
});

function setupMockSpawn() {
  mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
    const a = args ?? [];
    const sub = a[0];
    const stdout = sub === "rev-list" ? "0\n" : "";
    const child = new EventEmitter() as ReturnType<typeof import("node:child_process").spawn>;
    (child as unknown as { stdout: EventEmitter; stderr: EventEmitter }).stdout = new EventEmitter();
    (child as unknown as { stdout: EventEmitter; stderr: EventEmitter }).stderr = new EventEmitter();
    (child as unknown as { kill: () => boolean }).kill = () => true;
    if (sub === "clone") {
      const target = a[a.length - 1];
      try { fs.mkdirSync(path.join(target, ".git"), { recursive: true }); } catch {}
    }
    setImmediate(() => {
      if (stdout) (child as unknown as { stdout: EventEmitter }).stdout.emit("data", Buffer.from(stdout));
      child.emit("close", 0);
    });
    return child;
  });
}

function localRef(name: string, p: string) {
  return { name, type: "local" as const, path: p, description: "auto", hidden: false };
}

describe("ReferenceNavigationService 内部完整链路 (v1.2.2 架构)", () => {
  it("addReference 同时写 jsonc + 内存物化 + 通知", async () => {
    const fsPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refsvc-fs-"));
    const svc = createReferenceNavigationService([], { cwd: tmpCwd });
    await svc.start();

    let calls = 0;
    svc.onChange(() => { calls++; });

    await svc.addReference(localRef("shared", fsPath));

    // 1. 内存物化
    expect(svc.getAttached().map((r) => r.name)).toEqual(["shared"]);
    // 2. 通知触发
    expect(calls).toBeGreaterThanOrEqual(1);
    // 3. config 写盘
    const cfg = loadConfig({ cwd: tmpCwd });
    expect(cfg.references.map((r) => r.name)).toEqual(["shared"]);
    expect((cfg.references[0] as { path: string }).path).toBe(fsPath);

    await svc.stop();
    fs.rmdirSync(fsPath);
  });

  it("addReference 失败时抛 ReferenceConfigError（schema 拒绝）", async () => {
    const svc = createReferenceNavigationService([], { cwd: tmpCwd });
    await svc.start();

    // name 不符合 kebab-case（schema 拒绝）
    await expect(
      svc.addReference({ name: "BadName", type: "local", path: "/tmp/x", description: null, hidden: false }),
    ).rejects.toBeInstanceOf(ReferenceConfigError);

    // 失败时不写入 config 也不物化
    expect(svc.getAttached()).toEqual([]);

    await svc.stop();
  });

  it("removeReference 同时写 jsonc + 内存移除 + 通知", async () => {
    const fsPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refsvc-fs-"));
    const initial = localRef("dropme", fsPath);
    const svc = createReferenceNavigationService([initial], { cwd: tmpCwd });
    await svc.start();

    let calls = 0;
    svc.onChange(() => { calls++; });

    await svc.removeReference("dropme");

    expect(svc.getAttached()).toEqual([]);
    expect(calls).toBeGreaterThanOrEqual(1);
    const cfg = loadConfig({ cwd: tmpCwd });
    expect(cfg.references).toEqual([]);

    await svc.stop();
    fs.rmdirSync(fsPath);
  });

  it("架构契约：runtime-host 不直接 import config facade", async () => {
    // 静态检查：runtime-host.ts 不应 import config facade（getEffectiveConfig / updateConfigField）
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/entrypoints/vscode/webview/runtime-host.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/getEffectiveConfig/);
    expect(src).not.toMatch(/updateConfigField/);
  });
});