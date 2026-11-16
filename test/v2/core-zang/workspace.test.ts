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

  it("readTextWithMeta：普通文件返回全文与真实字节数，truncated=false", async () => {
    const ws = makeTmpWorkspace();
    try {
      const zang = construct(createWorkspaceZang({ root: ws.dir }));
      // 混合 ASCII 与中文：sizeBytes 是 UTF-8 字节数（中文 3 字节），不是字符数。
      const content = "abc经络";
      ws.write("meta.txt", content);

      const meta = await zang.readTextWithMeta("meta.txt");

      expect(meta.content).toBe(content);
      expect(meta.sizeBytes).toBe(Buffer.byteLength(content, "utf8"));
      expect(meta.truncated).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  it("readTextWithMeta：超过 v1 MAX_FILE_BYTES(200KB) 只回前缀并标记 truncated", async () => {
    const ws = makeTmpWorkspace();
    try {
      const zang = construct(createWorkspaceZang({ root: ws.dir }));
      // 纯 ASCII 保证字符数==字节数，截断边界可精确断言；200KB 边界烤在 v1 层。
      const full = "x".repeat(200_001);
      ws.write("big.txt", full);

      const meta = await zang.readTextWithMeta("big.txt");

      expect(meta.truncated).toBe(true);
      expect(meta.sizeBytes).toBe(200_001);
      expect(meta.content).toHaveLength(200_000);
      expect(meta.content).toBe(full.slice(0, 200_000));
    } finally {
      ws.cleanup();
    }
  });

  it("readTextWithMeta：目录路径由 v1 抛 WarpcodeError，错误原样透出", async () => {
    const ws = makeTmpWorkspace();
    try {
      const zang = construct(createWorkspaceZang({ root: ws.dir }));
      ws.mkdir("a-dir");

      await expect(zang.readTextWithMeta("a-dir")).rejects.toThrow(/Path is a directory/);
    } finally {
      ws.cleanup();
    }
  });

  it("readTextWithMeta：越界路径同样被 path-safety 拦截", async () => {
    const ws = makeTmpWorkspace();
    try {
      const zang = construct(createWorkspaceZang({ root: ws.dir }));
      await expect(zang.readTextWithMeta("../secret.txt")).rejects.toMatchObject({
        name: "WorkspacePathError",
      });
    } finally {
      ws.cleanup();
    }
  });
});
