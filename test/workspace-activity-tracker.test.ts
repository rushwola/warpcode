/**
 * v1.2.1 PR 5：VSCode 活动编辑器 + 最近打开文件追踪器。
 *
 * 覆盖：
 *  - LRU 容量 10：超出裁掉最旧的
 *  - 同一文件重复 setActiveEditor 只 emit 一次
 *  - 切到非文件 URI（pass null）保留 recentFiles 但 activeEditor=null
 *  - recordOpen 把路径推到最前
 *  - 已存在的路径 pushRecent 移到最前（不重复添加）
 *  - 状态对 runtime 暴露格式（path/languageId/line/column 都是 1-based）
 */
import { describe, expect, it } from "vitest";

import { WorkspaceActivityState } from "../src/entrypoints/vscode/workspace-activity-state.js";
import type { WorkspaceActivity } from "../src/runtime/types.js";

describe("WorkspaceActivityState", () => {
  it("starts with null activeEditor and empty recentFiles", () => {
    const emits: WorkspaceActivity[] = [];
    const state = new WorkspaceActivityState((a) => emits.push(a));
    const initial = state.current();
    expect(initial.activeEditor).toBeNull();
    expect(initial.recentFiles).toEqual([]);
    expect(emits).toEqual([]);
  });

  it("setActiveEditor emits + pushes to recent", () => {
    const emits: WorkspaceActivity[] = [];
    const state = new WorkspaceActivityState((a) => emits.push(a));
    state.setActiveEditor("src/a.ts", "typescript", 10, 5);
    expect(emits).toHaveLength(1);
    const current = state.current();
    expect(current.activeEditor).toEqual({
      path: "src/a.ts",
      languageId: "typescript",
      line: 10,
      column: 5,
    });
    expect(current.recentFiles).toHaveLength(1);
    expect(current.recentFiles[0]?.path).toBe("src/a.ts");
  });

  it("setActiveEditor same path skips emit (no flicker on cursor move)", () => {
    const emits: WorkspaceActivity[] = [];
    const state = new WorkspaceActivityState((a) => emits.push(a));
    state.setActiveEditor("src/a.ts", "typescript", 10, 5);
    state.setActiveEditor("src/a.ts", "typescript", 20, 8);  // 同一文件不同行
    expect(emits).toHaveLength(1);  // 只 emit 一次
  });

  it("setActiveEditor null keeps recentFiles, clears activeEditor", () => {
    const state = new WorkspaceActivityState(() => {});
    state.setActiveEditor("src/a.ts", "typescript", 1, 0);
    state.setActiveEditor(null);
    const current = state.current();
    expect(current.activeEditor).toBeNull();
    expect(current.recentFiles).toHaveLength(1);  // recentFiles 保留
    expect(current.recentFiles[0]?.path).toBe("src/a.ts");
  });

  it("recentFiles capacity capped at 10", () => {
    const state = new WorkspaceActivityState(() => {});
    for (let i = 0; i < 15; i++) {
      state.setActiveEditor(`f${i}.ts`, "typescript", 1, 0);
    }
    const recent = state.current().recentFiles;
    expect(recent.length).toBe(10);
    // 最近 10 条：f14..f5
    expect(recent[0]?.path).toBe("f14.ts");
    expect(recent[9]?.path).toBe("f5.ts");
  });

  it("setActiveEditor moves existing path to front of recentFiles", () => {
    const state = new WorkspaceActivityState(() => {});
    state.setActiveEditor("a.ts", "typescript", 1, 0);
    state.setActiveEditor("b.ts", "typescript", 1, 0);
    state.setActiveEditor("c.ts", "typescript", 1, 0);
    // a.ts 重新 active：应移到最前
    state.setActiveEditor("a.ts", "typescript", 1, 0);
    const recent = state.current().recentFiles;
    expect(recent.map((r) => r.path)).toEqual(["a.ts", "c.ts", "b.ts"]);
  });

  it("recordOpen pushes to recent but doesn't change active", () => {
    const state = new WorkspaceActivityState(() => {});
    state.setActiveEditor("a.ts", "typescript", 1, 0);
    state.recordOpen("b.ts");
    const current = state.current();
    expect(current.activeEditor?.path).toBe("a.ts");  // 不变
    expect(current.recentFiles.map((r) => r.path)).toEqual(["b.ts", "a.ts"]);
  });

  it("recordOpen emits only when path !== active", () => {
    const emits: WorkspaceActivity[] = [];
    const state = new WorkspaceActivityState((a) => emits.push(a));
    state.setActiveEditor("a.ts", "typescript", 1, 0);  // emit 1
    state.recordOpen("b.ts");  // emit 2 (path !== active)
    state.recordOpen("a.ts");  // no emit (path === active)
    expect(emits).toHaveLength(2);
  });

  it("setActiveEditor with same path keeps existing latest position", () => {
    const state = new WorkspaceActivityState(() => {});
    state.setActiveEditor("a.ts", "typescript", 1, 0);
    state.setActiveEditor("b.ts", "typescript", 1, 0);
    state.setActiveEditor("c.ts", "typescript", 1, 0);
    // 现在 recent: [c, b, a]
    state.setActiveEditor("a.ts", "typescript", 1, 0);
    // 不 emit（same path），但实际上 setActiveEditor 内部已经移动位置了
    // ……我们看 current 状态
    const recent = state.current().recentFiles;
    expect(recent.map((r) => r.path)).toEqual(["a.ts", "c.ts", "b.ts"]);
  });

  it("WorkspaceActivity shape contract (snapshot test)", () => {
    const state = new WorkspaceActivityState(() => {});
    state.setActiveEditor("src/auth/login.ts", "typescript", 42, 8);
    state.setActiveEditor("src/auth/session.ts", "typescript", 1, 0);
    const snapshot = state.current();
    expect(snapshot).toEqual({
      activeEditor: {
        path: "src/auth/session.ts",
        languageId: "typescript",
        line: 1,
        column: 0,
      },
      recentFiles: [
        { path: "src/auth/session.ts", openedAt: expect.any(Number) },
        { path: "src/auth/login.ts", openedAt: expect.any(Number) },
      ],
    });
  });
});
