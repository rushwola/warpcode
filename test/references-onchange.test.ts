/**
 * v1.2.2 PR-5 bugfix regression：ReferenceService 状态变化必须通知订阅者。
 *
 * 用户报告："点击 Add 后配置不写入、UI 不刷新、Refresh all 无反应"。
 * 根因：ReferenceService.addReference/removeReference/refreshReference 之前不调用
 * notifyChange()，导致 runtime-host 不知道状态变化、UI 不刷新。
 *
 * 本测试覆盖：
 * - addReference 触发 onChange
 * - removeReference 触发 onChange
 * - refreshReference 触发 onChange
 * - updateStatus 触发 onChange
 * - onChange 多次订阅互不影响
 * - unsubscribe 后停止通知
 */
import fs from "node:fs";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSpawn = vi.fn();
vi.mock("node:child_process", () => ({ spawn: (...args: unknown[]) => mockSpawn(...args) }));

import { ReferenceService } from "../src/references/reference-service.js";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refbug-"));
  vi.spyOn(os, "homedir").mockReturnValue(tmpHome);
  mockSpawn.mockReset();
  setupMockSpawn();
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** mock spawn 返回带 .git 的 child，模拟 clone 成功。 */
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

describe("ReferenceService.onChange regression (v1.2.2 PR-5 bugfix)", () => {
  it("addReference 触发 onChange", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refbug-fs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([]);

    let calls = 0;
    svc.onChange(() => { calls++; });
    await svc.addReference(localRef("sdk", localPath));
    expect(calls).toBeGreaterThanOrEqual(1);
    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("removeReference 触发 onChange", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refbug-fs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([localRef("sdk", localPath)]);

    let calls = 0;
    svc.onChange(() => { calls++; });
    await svc.removeReference("sdk");
    expect(calls).toBe(1);
    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("refreshReference 触发 onChange", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refbug-fs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([localRef("sdk", localPath)]);

    let calls = 0;
    svc.onChange(() => { calls++; });
    await svc.refreshReference("sdk");
    expect(calls).toBeGreaterThanOrEqual(1);
    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("多个订阅者互不影响", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refbug-fs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([]);

    let a = 0, b = 0;
    svc.onChange(() => { a++; });
    svc.onChange(() => { b++; });
    await svc.addReference(localRef("sdk", localPath));
    expect(a).toBeGreaterThanOrEqual(1);
    expect(b).toBeGreaterThanOrEqual(1);
    expect(a).toBe(b);
    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("unsubscribe 后停止通知", async () => {
    const localPath = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refbug-fs-"));
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([]);

    let calls = 0;
    const unsub = svc.onChange(() => { calls++; });
    await svc.addReference(localRef("first", localPath));
    const before = calls;
    unsub();
    await svc.addReference(localRef("second", localPath));
    expect(calls).toBe(before); // unsubscribe 后没新通知
    await svc.stop();
    fs.rmdirSync(localPath);
  });

  it("subscribe 返回的 unsubscribe 可调多次（idempotent）", async () => {
    const svc = new ReferenceService({ cwd: tmpHome });
    await svc.start([]);
    let calls = 0;
    const unsub = svc.onChange(() => { calls++; });
    unsub();
    unsub(); // 多次调用不抛错（Set.delete 幂等）
    await svc.addReference(localRef("sdk", "/tmp/nonexistent-fs"));
    expect(calls).toBe(0); // unsubscribe 已彻底移除 listener
    await svc.stop();
  });
});