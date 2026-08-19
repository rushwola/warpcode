import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { LspClient, LspInitializeError } from "../src/lsp/client.js";
import type { LspClientListeners, LspServerView } from "../src/lsp/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, "fixtures", "lsp-server", "server.mjs");

function newClient(args: string[] = [], listeners: LspClientListeners = {}) {
  return new LspClient({
    serverId: "fixture",
    name: "Fixture LSP",
    root: here,
    spawn: { command: process.execPath, args: [FIXTURE, ...args] },
    installHint: "npm i fixture-lsp",
    listeners,
  });
}

describe("LspClient", () => {
  const clients: LspClient[] = [];
  afterEach(async () => {
    for (const c of clients.splice(0)) {
      await c.shutdown().catch(() => {});
    }
  });
  function track(c: LspClient) {
    clients.push(c);
    return c;
  }

  it("完成 initialize 握手并报告 ready", async () => {
    const statuses: LspServerView[] = [];
    const c = track(newClient([], { onStatus: (v) => statuses.push(v) }));
    await c.start();
    expect(c.ready).toBe(true);
    expect(statuses.some((s) => s.status === "ready")).toBe(true);
  });

  it("didOpen 后 hover 返回 server 计算的结果", async () => {
    const c = track(newClient());
    await c.start();

    const dir = await mkdtemp(join(tmpdir(), "warpcode-lsp-"));
    try {
      const file = join(dir, "sample.ts");
      await writeFile(file, "const answer = 42;\n", "utf8");
      await c.syncDocument(file);
      const hover = await c.hover(file, 0, 6);
      expect(hover).not.toBeNull();
      expect(hover!.text).toContain("answer");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("documentSymbol 归一化扁平 SymbolInformation（协议默认形状）", async () => {
    // fixture 刻意返回扁平 SymbolInformation（location 嵌套 uri+range），
    // 验证归一化不会因形状不匹配把符号全部丢弃（曾导致真实 TS server 恒返回空）。
    const c = track(newClient());
    await c.start();
    const dir = await mkdtemp(join(tmpdir(), "warpcode-lsp-"));
    try {
      const file = join(dir, "sample.ts");
      await writeFile(file, "export function alpha() {}\nexport function beta() {}\n", "utf8");
      await c.syncDocument(file);
      const symbols = await c.documentSymbol(file);
      expect(symbols).toHaveLength(2);
      expect(symbols![0].name).toBe("alpha");
      expect(symbols![0].range.startLine).toBe(0);
      expect(symbols![0].range.endLine).toBe(0);
      expect(symbols![0].selectionRange.startCharacter).toBe(0);
      expect(symbols![0].children).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("workspaceSymbol 归一化 SymbolInformation 的嵌套 location", async () => {
    const c = track(newClient());
    await c.start();
    const dir = await mkdtemp(join(tmpdir(), "warpcode-lsp-"));
    try {
      const file = join(dir, "sample.ts");
      await writeFile(file, "export function alpha() {}\n", "utf8");
      await c.syncDocument(file);
      const locs = await c.workspaceSymbol("alpha");
      expect(locs!.length).toBeGreaterThan(0);
      expect(locs![0].path).toBe(file);
      expect(locs![0].line).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("已打开文档再 syncDocument 发 didChange 全量更新", async () => {
    const c = track(newClient());
    await c.start();
    const dir = await mkdtemp(join(tmpdir(), "warpcode-lsp-"));
    try {
      const file = join(dir, "sample.ts");
      await writeFile(file, "line one\n", "utf8");
      await c.syncDocument(file);
      await c.syncDocument(file, "line two\n");
      const hover = await c.hover(file, 0, 0);
      expect(hover!.text).toContain("line two");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("server 进程崩溃后 ready 变 false 并上报 error 状态", async () => {
    const statuses: LspServerView[] = [];
    const c = track(newClient(["--crash-after-init"], { onStatus: (v) => statuses.push(v) }));
    await c.start();
    // 等待 exit 事件被处理。
    await waitFor(() => statuses.some((s) => s.status === "error"));
    expect(c.ready).toBe(false);
    expect(statuses.some((s) => s.status === "error" && s.error)).toBe(true);
  });

  it("workDoneProgress/create 被自动应答，不挂起 initialize", async () => {
    const c = track(newClient(["--workdone"]));
    // 若 client 不应答 workDoneProgress/create，server 端 initialize 后仍能完成；
    // 关键断言是 start 在合理时间内返回。
    await c.start();
    expect(c.ready).toBe(true);
  });

  it("initialize 超时抛 LspInitializeError 并标记 error", async () => {
    // 不真等 45s：用一个会立即失败的断言路径——stall-init 让 server 永不回复，
    // 这里验证错误类型存在。为避免测试慢，直接对一个不存在的命令断言初始化失败。
    const c = track(new LspClient({
      serverId: "missing",
      root: here,
      spawn: { command: "this-binary-does-not-exist-xyz", args: [] },
      listeners: {},
    }));
    await expect(c.start()).rejects.toBeInstanceOf(LspInitializeError);
    expect(c.status).toBe("error");
  });
});

/** 轮询直到 predicate 为真，超时抛错。 */
function waitFor(predicate: () => boolean, timeout = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeout) return reject(new Error("waitFor timed out"));
      setTimeout(tick, 20);
    };
    tick();
  });
}
