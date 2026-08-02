import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  writeSessionMetadata,
  readSessionMetadata,
  listSessions,
  getMostRecentSession,
  type SessionMetadata,
} from "../src/persistence/session-metadata.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentloom-xxx-"));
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
});
