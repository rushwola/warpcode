/**
 * v1.2.2 PR-5 bugfix regression：public onChange 必须与 attachment hooks 同步触发。
 *
 * 用户报告：UI 点击 Add reference → "保存超时"。
 *
 * 根因：ReferenceNavigationService.notifyChange 只迭代 attachments + 调用 attachment.hooks；
 * 而 runtime-host 的 webview 推送订阅走 onChange(cb) 直接订阅 ReferenceService.changeListeners。
 * ReferenceService.notifyChange 触发 changeListeners → ReferenceNavigationService.start() 时
 * 注册的 listener（"() => notifyChange()"）→ 进入 ReferenceNavigationService.notifyChange →
 * 只对 attachments + hooks 做处理，外部 onChange 订阅者拿不到通知。
 *
 * 修复：ReferenceNavigationService.notifyChange 也调用 changeCallbacks；onChange(cb) 注册到
 * 本地 changeCallbacks 而不是 ReferenceService.changeListeners。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSpawn = vi.fn();
vi.mock("node:child_process", () => ({ spawn: (...args: unknown[]) => mockSpawn(...args) }));

import { ReferenceNavigationService, createReferenceNavigationService } from "../src/runtime/reference-navigation.js";
import { EventEmitter } from "node:events";
import { projectConfigPath } from "../src/runtime/config.js";

let tmpHome: string;
const originalModel = process.env.WARPCODE_MODEL;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-onchange-"));
  vi.spyOn(os, "homedir").mockReturnValue(tmpHome);
  mockSpawn.mockReset();
  setupMockSpawn();
  // 隔离：用户的 WARPCODE_MODEL=xxx（无 provider）会让 loadConfig 抛错
  delete process.env.WARPCODE_MODEL;
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  vi.restoreAllMocks();
  if (originalModel !== undefined) process.env.WARPCODE_MODEL = originalModel;
});

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-onchange-"));
  vi.spyOn(os, "homedir").mockReturnValue(tmpHome);
  mockSpawn.mockReset();
  setupMockSpawn();
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

void setupMockSpawn;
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
  return { name, type: "local" as const, path: p, description: null, hidden: false };
}

describe("ReferenceNavigationService.onChange (v1.2.2 PR-5 bugfix)", () => {
  it("addReference 后通过 onChange 注册的 listener 必须触发", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-fs-"));
    const svc = createReferenceNavigationService([], { cwd: tmpHome });
    await svc.start();

    let calls = 0;
    svc.onChange(() => { calls++; });

    await svc.addReference(localRef("sdk", localPath));
    expect(calls).toBeGreaterThanOrEqual(1);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("removeReference 后通过 onChange 注册的 listener 必须触发", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-fs-"));
    const svc = createReferenceNavigationService([localRef("sdk", localPath)], { cwd: tmpHome });
    await svc.start();

    let calls = 0;
    svc.onChange(() => { calls++; });

    await svc.removeReference("sdk");
    expect(calls).toBeGreaterThanOrEqual(1);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("refreshReference 后通过 onChange 注册的 listener 必须触发", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-fs-"));
    const svc = createReferenceNavigationService([localRef("sdk", localPath)], { cwd: tmpHome });
    await svc.start();

    let calls = 0;
    svc.onChange(() => { calls++; });

    await svc.refreshReference("sdk");
    expect(calls).toBeGreaterThanOrEqual(1);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("start 前 onChange 注册有效（订阅池独立于 start）", () => {
    const svc = createReferenceNavigationService([], { cwd: tmpHome });
    let calls = 0;
    svc.onChange(() => { calls++; });
    // start 未调用；订阅池一开始就存在，但 ReferenceService 还没运行
    // 不会触发。本测试仅验证 onChange 注册不抛错。
    expect(calls).toBe(0);
  });

  it("unsubscribe 后 listener 不再触发", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-fs-"));
    const svc = createReferenceNavigationService([], { cwd: tmpHome });
    await svc.start();

    let calls = 0;
    const unsub = svc.onChange(() => { calls++; });
    await svc.addReference(localRef("a", localPath));
    const before = calls;
    unsub();
    await svc.addReference(localRef("b", localPath));
    expect(calls).toBe(before);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("onChange listener 与 attachment hooks.onReferencesChanged 互不影响", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-fs-"));
    const svc = createReferenceNavigationService([], { cwd: tmpHome });
    await svc.start();

    let topLevelCalls = 0;
    svc.onChange(() => { topLevelCalls++; });

    // 模拟 attach（创建 attachment with hooks 但不实际注入 workspace/gate）
    // attach 内部会调 syncAttachment 走 svc.getAbsDirIndex()，本测试跳过 attach
    // 直接验证 onChange 独立触发。

    await svc.addReference(localRef("sdk", localPath));
    expect(topLevelCalls).toBeGreaterThanOrEqual(1);

    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("refreshReference(undefined) 重新读盘 + diff，让用户手改 jsonc 后能在 UI 看到", async () => {
    // 模拟"启动时 jsonc 里没有 ref，UI 上是空的；用户手编辑 jsonc 加了 ref；点 Refresh all →
    // UI 应当立刻显示新 ref"这条路径。
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-fs-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-cwd-"));
    const configFile = projectConfigPath(cwd);
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, "{}", "utf8");

    // 启动时配置为空
    const svc = createReferenceNavigationService([], { cwd });
    await svc.start();
    expect(svc.getAttached()).toEqual([]);

    // 用户手编辑 jsonc
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        references: [{ name: "sdk", type: "local", path: localPath, description: null, hidden: false }],
      }, null, 2),
      "utf8",
    );

    let calls = 0;
    svc.onChange(() => { calls++; });

    // 点 "Refresh all" 按钮（name 缺省）
    await svc.refreshReference();

    // 重新读盘后 byName 应当有 1 项；onChange 也必须触发
    expect(svc.getAttached().map((r) => r.name)).toEqual(["sdk"]);
    expect(calls).toBeGreaterThanOrEqual(1);

    // 反向：手删 jsonc 里的 ref → 再 Refresh → byName 应当清空
    fs.writeFileSync(configFile, "{}", "utf8");
    await svc.refreshReference();
    expect(svc.getAttached()).toEqual([]);

    await svc.stop();
    fs.rmSync(localPath, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("refreshReference(name) 不重读盘，只重做该 ref 的物化（避免误删用户手编辑的项）", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-fs-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-cwd-"));
    const configFile = projectConfigPath(cwd);
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, "{}", "utf8");

    // 启动时已有 sdk 和 docs 两条
    const svc = createReferenceNavigationService(
      [
        { name: "sdk", type: "local", path: localPath, description: null, hidden: false },
        { name: "docs", type: "local", path: localPath, description: null, hidden: false },
      ],
      { cwd },
    );
    await svc.start();
    expect(svc.getAttached().map((r) => r.name).sort()).toEqual(["docs", "sdk"]);

    // 用户手编辑 jsonc 改了 sdk 的 description；点行级 Refresh sdk → description 应更新
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        references: [
          { name: "sdk", type: "local", path: localPath, description: "updated", hidden: false },
          { name: "docs", type: "local", path: localPath, description: null, hidden: false },
        ],
      }, null, 2),
      "utf8",
    );
    await svc.refreshReference("sdk");
    const sdk = svc.getAttached().find((r) => r.name === "sdk");
    expect(sdk?.description).toBe("updated");
    // docs 没动过：仍然存在、description 仍为 null
    expect(svc.getAttached().find((r) => r.name === "docs")?.description).toBe(null);

    // 用户从 jsonc 删了 sdk → 行级 Refresh sdk → sdk 应从 byName 消失（docs 不受影响）
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        references: [
          { name: "docs", type: "local", path: localPath, description: null, hidden: false },
        ],
      }, null, 2),
      "utf8",
    );
    await svc.refreshReference("sdk");
    expect(svc.getAttached().map((r) => r.name)).toEqual(["docs"]);

    await svc.stop();
    fs.rmSync(localPath, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("isSameConfig 必须覆盖 description/hidden，否则手改描述 refresh 不生效（必须 reload window）", async () => {
    // 启动时 sdk 带描述"v1"
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-fs-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refnav-cwd-"));
    const configFile = projectConfigPath(cwd);
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, "{}", "utf8");

    const svc = createReferenceNavigationService(
      [{ name: "sdk", type: "local", path: localPath, description: "v1", hidden: false }],
      { cwd },
    );
    await svc.start();
    expect(svc.getAttached()[0].description).toBe("v1");

    // 用户手编辑 jsonc：只改 description
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        references: [{ name: "sdk", type: "local", path: localPath, description: "v2", hidden: false }],
      }, null, 2),
      "utf8",
    );

    // 点 Refresh all → 内存应当跟着变 v2
    await svc.refreshReference();
    expect(svc.getAttached()[0].description).toBe("v2");

    // hidden 字段同理
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        references: [{ name: "sdk", type: "local", path: localPath, description: "v2", hidden: true }],
      }, null, 2),
      "utf8",
    );
    await svc.refreshReference();
    expect(svc.getAttached()[0].hidden).toBe(true);

    await svc.stop();
    fs.rmSync(localPath, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
});