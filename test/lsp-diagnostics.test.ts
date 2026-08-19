/**
 * 诊断双通道测试（PR-4，spec §14.1）。
 *
 * 用带 --push-diag / --pull-diag 的假 server 验证：
 *   - push-only：didChange 后 server publishDiagnostics，waitForDiagnostics 拿到；
 *   - pull-only：声明 diagnosticProvider，client 发 textDocument/diagnostic 拿到；
 *   - race：push 快、pull 慢时不被慢通道拖死；
 *   - 干净文件（空诊断）也能快速解锁，不干等 5s；
 *   - formatter 截断到 20 条 error。
 */
import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { LspClient } from "../src/lsp/client.js";
import { formatDiagnosticsReport } from "../src/lsp/diagnostic.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, "fixtures", "lsp-server", "server.mjs");

function newClient(args: string[] = []) {
  return new LspClient({
    serverId: "fixture",
    name: "Fixture LSP",
    root: here,
    spawn: { command: process.execPath, args: [FIXTURE, ...args] },
    listeners: {},
  });
}

describe("LSP diagnostics", () => {
  const clients: LspClient[] = [];
  const tempDirs: string[] = [];
  afterEach(async () => {
    for (const c of clients.splice(0)) {
      await c.shutdown().catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function tempFile(name: string, content: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "warpcode-diag-"));
    tempDirs.push(dir);
    const file = join(dir, name);
    await writeFile(file, content, "utf8");
    return file;
  }

  it("push-only: didChange 后等到 publishDiagnostics", async () => {
    const c = newClient(["--push-diag"]);
    clients.push(c);
    await c.start();

    const file = await tempFile("sample.ts", "const a = 1;\nconst b = ERROR_HERE;\n");
    const version = await c.syncDocument(file, "const a = 1;\nconst b = ERROR_HERE;\n");
    const diagnostics = await c.waitForDiagnostics(file, version);
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics.some((d) => typeof d.message === "string" && d.message.includes("unexpected"))).toBe(true);
  });

  it("pull-only: 发 textDocument/diagnostic 拿到诊断", async () => {
    const c = newClient(["--pull-diag"]);
    clients.push(c);
    await c.start();

    const file = await tempFile("sample.ts", "const x = ERROR_NOW;\n");
    const version = await c.syncDocument(file, "const x = ERROR_NOW;\n");
    const diagnostics = await c.waitForDiagnostics(file, version);
    expect(diagnostics.length).toBeGreaterThan(0);
  });

  it("race: push 快、pull 慢时不被慢 pull 拖死", async () => {
    // pull 延迟 800ms；push setImmediate 即发，应远早于 pull 解锁。
    const c = newClient(["--push-diag", "--pull-diag", "--pull-delay-ms", "800"]);
    clients.push(c);
    await c.start();

    const file = await tempFile("sample.ts", "const y = ERROR_FAST;\n");
    const version = await c.syncDocument(file, "const y = ERROR_FAST;\n");
    const start = Date.now();
    const diagnostics = await c.waitForDiagnostics(file, version);
    const elapsed = Date.now() - start;
    expect(diagnostics.length).toBeGreaterThan(0);
    // push 在几毫秒内到达，必须显著快于 800ms 的慢 pull。
    expect(elapsed).toBeLessThan(500);
  });

  it("干净文件（空诊断）也能快速解锁，不干等满 5s", async () => {
    const c = newClient(["--push-diag"]);
    clients.push(c);
    await c.start();

    const file = await tempFile("sample.ts", "const clean = true;\n");
    const version = await c.syncDocument(file, "const clean = true;\n");
    const start = Date.now();
    const diagnostics = await c.waitForDiagnostics(file, version);
    const elapsed = Date.now() - start;
    expect(diagnostics).toHaveLength(0);
    // server setImmediate 就 push 空诊断；应在几十毫秒内解锁，绝不等满 5s。
    expect(elapsed).toBeLessThan(1000);
  });

  it("formatDiagnosticsReport 只注入 error 并截断到 20 条", () => {
    const errors = Array.from({ length: 25 }, (_, i) => ({
      message: `error ${i}`,
      severity: 1,
      source: "ts",
      range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } },
    }));
    const report = formatDiagnosticsReport("src/a.ts", errors as never);
    expect(report).toContain('<diagnostics file="src/a.ts">');
    expect(report).toContain("ERROR [1:1] (ts) error 0");
    expect(report).toContain("... and 5 more");
    expect(report).not.toContain("error 20");
    expect(report).toContain("</diagnostics>");
  });

  it("formatDiagnosticsReport 无 error 时返回空字符串", () => {
    const warnings = [{ message: "w", severity: 2, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }];
    expect(formatDiagnosticsReport("src/a.ts", warnings as never)).toBe("");
  });
});
