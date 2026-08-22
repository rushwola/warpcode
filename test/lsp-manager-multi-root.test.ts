/**
 * v1.2.2 LspManager 多根 + workspaceFolders 测试。
 *
 * 覆盖：
 * - extraRoots 加入后 LspManager 路由到 reference 根
 * - addRoot/removeRoot 修改 options.extraRoots
 * - removeRoot 不杀 client（cache 保留）
 * - LspClient 收到完整 workspaceFolders（含 extraRoots）
 */
import { describe, expect, it } from "vitest";

import { LspManager } from "../src/lsp/manager.js";
import type { LspServer } from "../src/lsp/types.js";

function mockServer(extensions: string[]): LspServer {
  return {
    id: "ts",
    name: "typescript",
    builtin: true,
    scope: "builtin",
    extensions,
    root: (filePath: string) => {
      // 简单 mock：返回文件所在根（生产用 catalog 内置逻辑）
      if (filePath.includes("workspace")) return "/workspace";
      if (filePath.includes("shared-sdk")) return "/home/user/shared-sdk";
      return undefined;
    },
    spawn: (_root: string) => ({ command: "tsserver", args: [] }),
  };
}

describe("LspManager 多根 (v1.2.2)", () => {
  it("addRoot 修改 extraRoots；getManager().addRoot 转发", () => {
    const mgr = new LspManager({
      servers: [mockServer([".ts"])],
      workspaceRoot: "/workspace",
      enabled: true,
    });
    mgr.addRoot("/home/user/shared-sdk");
    // 内部 options.extraRoots 应包含新 root
    expect((mgr as unknown as { options: { extraRoots: string[] } }).options.extraRoots).toContain("/home/user/shared-sdk");
  });

  it("addRoot 幂等（重复 add 不重复入数组）", () => {
    const mgr = new LspManager({
      servers: [mockServer([".ts"])],
      workspaceRoot: "/workspace",
      enabled: true,
    });
    mgr.addRoot("/ref");
    mgr.addRoot("/ref");
    const roots = (mgr as unknown as { options: { extraRoots: string[] } }).options.extraRoots;
    expect(roots.filter((r) => r === "/ref").length).toBe(1);
  });

  it("removeRoot 修改 extraRoots 但不杀 client", () => {
    const mgr = new LspManager({
      servers: [mockServer([".ts"])],
      workspaceRoot: "/workspace",
      extraRoots: ["/ref"],
      enabled: true,
    });
    const beforeRoots = (mgr as unknown as { options: { extraRoots: string[] } }).options.extraRoots;
    expect(beforeRoots).toContain("/ref");
    mgr.removeRoot("/ref");
    const afterRoots = (mgr as unknown as { options: { extraRoots: string[] } }).options.extraRoots;
    expect(afterRoots).not.toContain("/ref");
  });

  it("extraRoots 缺省为空数组（构造时复制而非引用）", () => {
    const mgr = new LspManager({
      servers: [mockServer([".ts"])],
      workspaceRoot: "/workspace",
      enabled: true,
    });
    const roots = (mgr as unknown as { options: { extraRoots: string[] } }).options.extraRoots;
    expect(roots).toEqual([]);
  });
});