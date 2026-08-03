import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  writeSessionMetadata,
  readSessionMetadata,
  listSessions,
  getMostRecentSession,
  deleteSession,
  renameSession,
  clearAllSessions,
  type SessionMetadata,
} from "../src/persistence/session-metadata.js";
import { existsSync } from "node:fs";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-xxx-"));
  tempDirs.push(dir);
  return dir;
}

describe("session-metadata", () => {
  it("写入后能正确读取", async () => {
    const cwd = await createTempDir();
    const sessionId = "session-test-123";

    await writeSessionMetadata(
      sessionId,
      {
        name: "测试会话",
        provider: "openai-compatible",
        model: "claude-sonnet",
        turnCount: 5,
      },
      { cwd }
    );

    const meta = await readSessionMetadata(sessionId, { cwd });
    expect(meta).toMatchObject({
      id: sessionId,
      name: "测试会话",
      provider: "openai-compatible",
      model: "claude-sonnet",
      turnCount: 5,
    });
  });

  it("支持增量更新", async () => {
    const cwd = await createTempDir();
    const sessionId = "session-test-123";

    await writeSessionMetadata(sessionId, { name: "初始名称" }, { cwd });
    await writeSessionMetadata(sessionId, { turnCount: 10 }, { cwd });

    const meta = await readSessionMetadata(sessionId, { cwd });
    expect(meta?.name).toBe("初始名称");
    expect(meta?.turnCount).toBe(10);
  });

  it("读取不存在的会话返回 null", async () => {
    const cwd = await createTempDir();
    const meta = await readSessionMetadata("nonexistent", { cwd });
    expect(meta).toBeNull();
  });

  it("listSessions 按 lastActiveAt 倒序排列", async () => {
    const cwd = await createTempDir();

    // 写入 3 个会话，按顺序写入但时间倒序
    const now = new Date("2024-01-15T12:00:00.000Z");
    await writeSessionMetadata(
      "session-oldest",
      { name: "最早的会话", lastActiveAt: new Date(now.getTime() - 2000).toISOString() },
      { cwd }
    );
    await writeSessionMetadata(
      "session-middle",
      { name: "中间的会话", lastActiveAt: new Date(now.getTime() - 1000).toISOString() },
      { cwd }
    );
    await writeSessionMetadata(
      "session-newest",
      { name: "最新的会话", lastActiveAt: now.toISOString() },
      { cwd }
    );

    const sessions = await listSessions({ cwd });
    expect(sessions).toHaveLength(3);
    expect(sessions[0].id).toBe("session-newest");
    expect(sessions[1].id).toBe("session-middle");
    expect(sessions[2].id).toBe("session-oldest");
  });

  it("无会话时 listSessions 返回空数组", async () => {
    const cwd = await createTempDir();
    const sessions = await listSessions({ cwd });
    expect(sessions).toEqual([]);
  });

  it("getMostRecentSession 返回最近的会话", async () => {
    const cwd = await createTempDir();

    await writeSessionMetadata("session-1", { name: "会话 1" }, { cwd });
    // 等待一小段时间确保时间戳不同
    await new Promise((r) => setTimeout(r, 5));
    await writeSessionMetadata("session-2", { name: "会话 2" }, { cwd });

    const recent = await getMostRecentSession({ cwd });
    expect(recent?.id).toBe("session-2");
  });

  it("getMostRecentSession 无会话时返回 null", async () => {
    const cwd = await createTempDir();
    const recent = await getMostRecentSession({ cwd });
    expect(recent).toBeNull();
  });

  it("默认值填充正确", async () => {
    const cwd = await createTempDir();
    const sessionId = "session-test-defaults";

    // 只传最少字段
    await writeSessionMetadata(sessionId, {}, { cwd });

    const meta = (await readSessionMetadata(sessionId, { cwd }))!;
    expect(meta.id).toBe(sessionId);
    expect(meta.name).toBeNull();
    expect(meta.createdAt).toBeTruthy();
    expect(meta.lastActiveAt).toBeTruthy();
    expect(meta.turnCount).toBe(0);
    expect(meta.usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  });

  describe("deleteSession", () => {
    it("删除会话的 meta 和 log 文件", async () => {
      const cwd = await createTempDir();
      const sessionId = "session-to-delete";

      await writeSessionMetadata(sessionId, { name: "待删除" }, { cwd });
      // 手动创建一个 log 文件模拟真实情况
      const logPath = require("path").join(cwd, ".warpcode", "sessions", `${sessionId}.jsonl`);
      require("fs").writeFileSync(logPath, '{"type":"session_start"}\n');

      expect(await readSessionMetadata(sessionId, { cwd })).not.toBeNull();
      expect(existsSync(logPath)).toBe(true);

      await deleteSession(sessionId, { cwd });

      expect(await readSessionMetadata(sessionId, { cwd })).toBeNull();
      expect(existsSync(logPath)).toBe(false);
    });

    it("删除不存在的会话不报错", async () => {
      const cwd = await createTempDir();
      await expect(deleteSession("nonexistent", { cwd })).resolves.not.toThrow();
    });

    it("删除后 listSessions 不再包含该会话", async () => {
      const cwd = await createTempDir();
      await writeSessionMetadata("s1", { name: "保留" }, { cwd });
      await writeSessionMetadata("s2", { name: "删除" }, { cwd });

      expect((await listSessions({ cwd })).length).toBe(2);
      await deleteSession("s2", { cwd });
      const sessions = await listSessions({ cwd });
      expect(sessions.length).toBe(1);
      expect(sessions[0].id).toBe("s1");
    });
  });

  describe("renameSession", () => {
    it("修改会话名称", async () => {
      const cwd = await createTempDir();
      const sessionId = "session-rename";

      await writeSessionMetadata(sessionId, { name: "原名" }, { cwd });
      await renameSession(sessionId, "新名称", { cwd });

      const meta = await readSessionMetadata(sessionId, { cwd });
      expect(meta?.name).toBe("新名称");
    });

    it("传空字符串清除名称", async () => {
      const cwd = await createTempDir();
      const sessionId = "session-rename-clear";

      await writeSessionMetadata(sessionId, { name: "有名字" }, { cwd });
      await renameSession(sessionId, "", { cwd });

      const meta = await readSessionMetadata(sessionId, { cwd });
      expect(meta?.name).toBeNull();
    });

    it("传 null 清除名称", async () => {
      const cwd = await createTempDir();
      const sessionId = "session-rename-null";

      await writeSessionMetadata(sessionId, { name: "有名字" }, { cwd });
      await renameSession(sessionId, null, { cwd });

      const meta = await readSessionMetadata(sessionId, { cwd });
      expect(meta?.name).toBeNull();
    });

    it("名称会 trim 前后空格", async () => {
      const cwd = await createTempDir();
      const sessionId = "session-rename-trim";

      await writeSessionMetadata(sessionId, { name: "old" }, { cwd });
      await renameSession(sessionId, "  new name  ", { cwd });

      const meta = await readSessionMetadata(sessionId, { cwd });
      expect(meta?.name).toBe("new name");
    });
  });

  describe("clearAllSessions", () => {
    it("清空所有会话文件", async () => {
      const cwd = await createTempDir();
      await writeSessionMetadata("s1", {}, { cwd });
      await writeSessionMetadata("s2", {}, { cwd });
      await writeSessionMetadata("s3", {}, { cwd });

      expect((await listSessions({ cwd })).length).toBe(3);
      await clearAllSessions({ cwd });
      expect(await listSessions({ cwd })).toEqual([]);
    });

    it("保留 sessions 目录本身", async () => {
      const cwd = await createTempDir();
      await writeSessionMetadata("s1", {}, { cwd });
      const sessionsDir = require("path").join(cwd, ".warpcode", "sessions");

      await clearAllSessions({ cwd });
      expect(existsSync(sessionsDir)).toBe(true);
    });

    it("目录不存在时不报错", async () => {
      const cwd = await createTempDir();
      await expect(clearAllSessions({ cwd })).resolves.not.toThrow();
    });

    it("只删 .meta.json 和 .jsonl 文件，不删其他文件", async () => {
      const cwd = await createTempDir();
      await writeSessionMetadata("s1", {}, { cwd });
      const sessionsDir = require("path").join(cwd, ".warpcode", "sessions");
      // 放一个奇怪的文件
      require("fs").writeFileSync(require("path").join(sessionsDir, "README.txt"), "hello");

      await clearAllSessions({ cwd });

      expect(existsSync(require("path").join(sessionsDir, "README.txt"))).toBe(true);
      expect((await listSessions({ cwd })).length).toBe(0);
    });
  });
});
