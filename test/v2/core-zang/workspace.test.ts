/**
 * workspace 脏腑：root 暴露、文本读写、路径越界由 v1 path-safety 拒绝。
 */
import { describe, expect, it } from "vitest";
import { createWorkspaceZang } from "../../../src/v2/plugins/core-zang/workspace.js";
import { construct } from "../support/kernel-harness.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";

describe("v2 workspace 脏腑 路径安全与文本读写", () => {
  it("root 规范化为绝对路径，resolveSafePath 在根内解析", () => {
    const ws = makeTmpWorkspace();
    try {
      const zang = construct(createWorkspaceZang({ root: ws.dir }));
      expect(zang.root).toBe(ws.dir);
      expect(zang.resolveSafePath("a/b.txt")).toBe(ws.path("a", "b.txt"));
    } finally {
      ws.cleanup();
    }
  });

  it("writeText 后 readText 读回一致内容", async () => {
    const ws = makeTmpWorkspace();
    try {
      const zang = construct(createWorkspaceZang({ root: ws.dir }));
      await zang.writeText("note.txt", "hello 经络");
      expect(await zang.readText("note.txt")).toBe("hello 经络");
    } finally {
      ws.cleanup();
    }
  });

  it("父目录回溯越界抛 WorkspacePathError，不逃逸工作区", async () => {
    const ws = makeTmpWorkspace();
    try {
      const zang = construct(createWorkspaceZang({ root: ws.dir }));
      await expect(zang.readText("../outside.txt")).rejects.toMatchObject({
        name: "WorkspacePathError",
      });
      await expect(zang.writeText("../escape.txt", "x")).rejects.toMatchObject({
        name: "WorkspacePathError",
      });
    } finally {
      ws.cleanup();
    }
  });
});
