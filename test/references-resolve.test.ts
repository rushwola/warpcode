/**
 * @-路径语法解析测试（v1.2.2）。
 *
 * 覆盖：命中 reference、unknown invalid、空路径、workspace 路径不动。
 */
import { describe, expect, it } from "vitest";

import { classifyAbsPath, parseReferencePath } from "../src/references/resolve.js";

describe("parseReferencePath", () => {
  const refs = new Set(["sdk", "design-system"]);

  it("命中已挂载 reference", () => {
    expect(parseReferencePath("@sdk/src/auth.ts", refs)).toEqual({
      kind: "reference",
      refName: "sdk",
      relPath: "src/auth.ts",
    });
  });

  it("支持深路径", () => {
    expect(parseReferencePath("@design-system/src/components/Button.tsx", refs)).toEqual({
      kind: "reference",
      refName: "design-system",
      relPath: "src/components/Button.tsx",
    });
  });

  it("无 @ 前缀走 workspace", () => {
    expect(parseReferencePath("src/auth.ts", refs)).toEqual({
      kind: "workspace",
      relPath: "src/auth.ts",
    });
  });

  it("@ 后无路径 invalid", () => {
    const r = parseReferencePath("@sdk", refs);
    expect(r.kind).toBe("invalid");
  });

  it("@ 后无 / invalid", () => {
    const r = parseReferencePath("@sdk", refs);
    expect(r.kind).toBe("invalid");
    if (r.kind === "invalid") expect(r.reason).toMatch(/subpath/);
  });

  it("unknown reference invalid", () => {
    const r = parseReferencePath("@unknown/path", refs);
    expect(r.kind).toBe("invalid");
    if (r.kind === "invalid") expect(r.reason).toMatch(/unknown reference/);
  });

  it("@ 名字为空 invalid", () => {
    const r = parseReferencePath("@/path", refs);
    expect(r.kind).toBe("invalid");
  });

  it("@ref/ 后路径为空 invalid", () => {
    const r = parseReferencePath("@sdk/", refs);
    expect(r.kind).toBe("invalid");
  });
});

describe("classifyAbsPath", () => {
  const idx = new Map<string, string>([
    ["/home/user/sdk", "sdk"],
    ["/home/user/.warpcode/repos/github.com/org/repo@main", "design-system"],
  ]);

  it("exact match", () => {
    expect(classifyAbsPath(idx, "/home/user/sdk")).toBe("sdk");
  });

  it("containment match 命中子路径", () => {
    expect(classifyAbsPath(idx, "/home/user/sdk/src/auth.ts")).toBe("sdk");
    expect(classifyAbsPath(idx, "/home/user/.warpcode/repos/github.com/org/repo@main/src/foo.ts")).toBe("design-system");
  });

  it("非 reference 路径返回 null", () => {
    expect(classifyAbsPath(idx, "/workspace/src/auth.ts")).toBeNull();
  });

  it("空 absDir（物化失败）跳过", () => {
    const idx2 = new Map<string, string>([["", "broken"]]);
    expect(classifyAbsPath(idx2, "/workspace/foo")).toBeNull();
  });
});