import { describe, expect, it } from "vitest";
import type { Diagnostic } from "vscode-languageserver-types";

import {
  WorkspaceDiagnosticsInjector,
  injectWorkspaceDiagnostics,
} from "../src/project-index/diagnostics/workspace-diagnostics.js";

function diag(message: string, line: number, severity?: Diagnostic["severity"]): Diagnostic {
  return {
    message,
    severity,
    range: { start: { line, character: 0 }, end: { line, character: 5 } },
  };
}

function source(entries: Array<{ relativePath: string; diagnostics: Diagnostic[] }>) {
  return {
    calls: 0,
    async collectWorkspaceDiagnostics() {
      this.calls++;
      return entries;
    },
  };
}

describe("WorkspaceDiagnosticsInjector", () => {
  it("首轮把 error 渲染成 <workspace_diagnostics> 段", async () => {
    const injector = new WorkspaceDiagnosticsInjector();
    const src = source([
      { relativePath: "src/a.ts", diagnostics: [diag("bad", 2), diag("also bad", 5)] },
      { relativePath: "src/b.ts", diagnostics: [diag("oops", 0)] },
    ]);
    const text = await injector.build(src, 1_000);
    expect(text).not.toBeNull();
    expect(text).toContain("<workspace_diagnostics>");
    expect(text).toContain("src/a.ts (2 errors)");
    expect(text).toContain("bad");
    expect(text).toContain("src/b.ts");
  });

  it("只包含 error，忽略 warning/info", async () => {
    const injector = new WorkspaceDiagnosticsInjector();
    const src = source([
      { relativePath: "a.ts", diagnostics: [diag("err", 0, 1), diag("warn", 1, 2), diag("info", 2, 3)] },
    ]);
    const text = await injector.build(src, 1_000);
    expect(text).toContain("err");
    expect(text).not.toContain("warn");
    expect(text).not.toContain("info");
  });

  it("30s 节流：窗口内第二次直接返回 null 且不查询", async () => {
    const injector = new WorkspaceDiagnosticsInjector();
    const src = source([{ relativePath: "a.ts", diagnostics: [diag("err", 0)] }]);
    const first = await injector.build(src, 1_000);
    expect(first).not.toBeNull();
    const second = await injector.build(src, 1_000 + 5_000);
    expect(second).toBeNull();
    // 节流命中时不应再次 collectWorkspaceDiagnostics。
    expect(src.calls).toBe(1);
  });

  it("相同指纹去重：30s 后未变化的文件不再投递", async () => {
    const injector = new WorkspaceDiagnosticsInjector();
    const entries = [{ relativePath: "a.ts", diagnostics: [diag("err", 0)] }];
    const first = await injector.build(source(entries), 1_000);
    expect(first).not.toBeNull();
    const second = await injector.build(source(entries), 1_000 + 31_000);
    expect(second).toBeNull();
  });

  it("invalidateFile 后该文件重新投递", async () => {
    const injector = new WorkspaceDiagnosticsInjector();
    const entries = [{ relativePath: "a.ts", diagnostics: [diag("err", 0)] }];
    await injector.build(source(entries), 1_000);
    injector.invalidateFile("a.ts");
    const second = await injector.build(source(entries), 1_000 + 31_000);
    expect(second).not.toBeNull();
    expect(second).toContain("a.ts");
  });

  it("诊断变化（新 message）后再次投递", async () => {
    const injector = new WorkspaceDiagnosticsInjector();
    await injector.build(
      source([{ relativePath: "a.ts", diagnostics: [diag("old error", 0)] }]),
      1_000,
    );
    const second = await injector.build(
      source([{ relativePath: "a.ts", diagnostics: [diag("new error", 0)] }]),
      1_000 + 31_000,
    );
    expect(second).toContain("new error");
    expect(second).not.toContain("old error");
  });

  it("无 error 时返回 null", async () => {
    const injector = new WorkspaceDiagnosticsInjector();
    const src = source([{ relativePath: "a.ts", diagnostics: [diag("warn only", 0, 2)] }]);
    expect(await injector.build(src, 1_000)).toBeNull();
  });

  it("source 抛错（含竞速超时）时返回 null 而非抛出", async () => {
    const injector = new WorkspaceDiagnosticsInjector();
    const src = {
      async collectWorkspaceDiagnostics(): Promise<never> {
        throw new Error("boom");
      },
    };
    await expect(injector.build(src, 1_000)).resolves.toBeNull();
  });

  it("最多 30 条", async () => {
    const injector = new WorkspaceDiagnosticsInjector();
    const many = Array.from({ length: 60 }, (_, i) =>
      ({ relativePath: `f${i}.ts`, diagnostics: [diag(`e${i}`, 0)] }));
    const text = await injector.build(source(many), 1_000);
    const lines = text!.split("\n").filter((l) => /^\s+\d+:\d+/.test(l));
    expect(lines.length).toBeLessThanOrEqual(30);
  });
});

describe("injectWorkspaceDiagnostics", () => {
  it("非空文本时追加一条 system 消息", () => {
    const messages = [{ id: "m1", role: "assistant" as const, content: [{ type: "text" as const, text: "hi" }] }];
    const out = injectWorkspaceDiagnostics(messages, "<workspace_diagnostics>\nx\n</workspace_diagnostics>");
    expect(out).toHaveLength(2);
    expect(out[1].role).toBe("system");
  });

  it("空文本返回原数组引用", () => {
    const messages = [{ id: "m1", role: "assistant" as const, content: [{ type: "text" as const, text: "hi" }] }];
    expect(injectWorkspaceDiagnostics(messages, "   ")).toBe(messages);
  });
});
