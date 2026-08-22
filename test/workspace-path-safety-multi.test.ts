/**
 * v1.2.2 path safety 多根测试。
 *
 * 覆盖：
 * - resolveSafeReferencePath 命中 reference
 * - 未知 reference invalid
 * - 无 @ 前缀抛错
 * - ".." 逃逸 reference root 抛错
 * - workspace.resolvePath 内部判 @ 前缀分流
 */
import { describe, expect, it } from "vitest";

import { resolveSafeReferencePath } from "../src/workspace/path-safety.js";
import { createWorkspace } from "../src/workspace/workspace.js";

describe("resolveSafeReferencePath (v1.2.2)", () => {
  const refs = new Map([
    ["sdk", "/home/user/sdk"],
    ["design-system", "/Users/me/.warpcode/repos/github.com/org/repo@main"],
  ]);

  it("命中已挂载 reference", () => {
    expect(resolveSafeReferencePath(refs, "@sdk/src/auth.ts")).toEqual({
      name: "sdk",
      absolute: "/home/user/sdk/src/auth.ts",
    });
  });

  it("git reference 路径解析", () => {
    expect(resolveSafeReferencePath(refs, "@design-system/src/Button.tsx")).toEqual({
      name: "design-system",
      absolute: "/Users/me/.warpcode/repos/github.com/org/repo@main/src/Button.tsx",
    });
  });

  it("unknown reference 抛错", () => {
    expect(() => resolveSafeReferencePath(refs, "@unknown/path")).toThrow(/unknown reference/);
  });

  it("@ 后无路径抛错", () => {
    expect(() => resolveSafeReferencePath(refs, "@sdk")).toThrow(/subpath/);
  });

  it("无 @ 前缀抛错（必须走 workspace.resolvePath）", () => {
    expect(() => resolveSafeReferencePath(refs, "src/auth.ts")).toThrow(/@-prefixed/);
  });

  it(".. 逃逸 reference root 抛错", () => {
    expect(() => resolveSafeReferencePath(refs, "@sdk/../../../etc/passwd")).toThrow(/escapes its root/);
  });
});

describe("workspace.resolvePath 集成（v1.2.2）", () => {
  it("无 reference roots 时 @ 路径抛错（与一致行为）", () => {
    const ws = createWorkspace("/home/user/project");
    expect(() => ws.resolvePath("@sdk/src/auth.ts")).toThrow(/unknown reference/);
  });

  it("注入 reference roots 后 @ 路径正确解析", () => {
    const ws = createWorkspace("/home/user/project");
    ws.setReferenceRoots?.(new Map([["sdk", "/home/user/sdk"]]));
    expect(ws.resolvePath("@sdk/src/auth.ts")).toBe("/home/user/sdk/src/auth.ts");
  });

  it("workspace 路径不受影响（原行为）", () => {
    const ws = createWorkspace("/home/user/project");
    expect(ws.resolvePath("src/auth.ts")).toBe("/home/user/project/src/auth.ts");
  });

  it(".. 逃逸 workspace 仍抛错", () => {
    const ws = createWorkspace("/home/user/project");
    expect(() => ws.resolvePath("../../../etc/passwd")).toThrow(/outside workspace root/);
  });

  it("setReferenceRoots(undefined) → 关闭 @ 路径", () => {
    const ws = createWorkspace("/home/user/project");
    ws.setReferenceRoots?.(new Map([["sdk", "/home/user/sdk"]]));
    expect(ws.resolvePath("@sdk/x")).toBe("/home/user/sdk/x");
    ws.setReferenceRoots?.(new Map());
    expect(() => ws.resolvePath("@sdk/x")).toThrow(/unknown reference/);
  });
});