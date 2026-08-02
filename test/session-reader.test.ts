import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { readSessionEvents, rebuildMessages } from "../src/persistence/session-reader.js";
import type { SessionLogEvent } from "../src/persistence/session-log.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentloom-xxx-"));
  tempDirs.push(dir);
  return dir;
}

async function writeJsonl(cwd: string, sessionId: string, events: SessionLogEvent[]): Promise<void> {
  const sessionsDir = path.join(cwd, ".agentloom", "sessions");
  await mkdir(sessionsDir, { recursive: true });

  const content = events.map((e) => JSON.stringify(e)).join("\n");
  await writeFile(path.join(sessionsDir, `${sessionId}.jsonl`), content, "utf8");
}

describe("session-reader", () => {
  it("解析正常的 JSONL 文件", async () => {
    const cwd = await createTempDir();
    const sessionId = "session-test-123";

    const events: SessionLogEvent[] = [
      { type: "session_start", id: sessionId, createdAt: "2024-01-01T00:00:00.000Z" },
      {
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "你好" }] },
      },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "你好！" }] },
      },
    ];

    await writeJsonl(cwd, sessionId, events);

    const result = await readSessionEvents(sessionId, { cwd });
    expect(result).toHaveLength(3);
    expect(result[0].type).toBe("session_start");
    expect(result[1].type).toBe("message");
  });

  it("文件不存在时返回空数组", async () => {
    const cwd = await createTempDir();
    const result = await readSessionEvents("nonexistent", { cwd });
    expect(result).toEqual([]);
  });

  it("跳过无法解析的行（崩溃场景）", async () => {
    const cwd = await createTempDir();
    const sessionId = "session-test-123";

    const sessionsDir = path.join(cwd, ".agentloom", "sessions");
    await mkdir(sessionsDir, { recursive: true });

    // 模拟崩溃场景：部分 JSON 截断
    const brokenJsonl = [
      JSON.stringify({ type: "session_start", id: sessionId, createdAt: "2024-01-01T00:00:00.000Z" }),
      '{"type":"message","message":{role:"user",', // 截断的坏行
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "你好！" }] },
      }),
    ].join("\n");

    await writeFile(path.join(sessionsDir, `${sessionId}.jsonl`), brokenJsonl, "utf8");

    const result = await readSessionEvents(sessionId, { cwd });
    expect(result).toHaveLength(2); // 坏行被跳过
    expect(result[0].type).toBe("session_start");
    expect(result[1].type).toBe("message");
  });

  it("rebuildMessages 只保留 message 类型事件", async () => {
    const sessionId = "session-test-123";
    const events: SessionLogEvent[] = [
      { type: "session_start", id: sessionId, createdAt: "2024-01-01T00:00:00.000Z" },
      {
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "你好" }] },
      },
      { type: "tool_call", toolCall: { type: "tool_call", id: "1", name: "read_file", input: {} } },
      {
        type: "tool_result",
        toolResult: { type: "tool_result", toolCallId: "1", content: "result", isError: false },
      },
      {
        type: "hook_execution",
        execution: {
          hookId: "hook-1",
          hookEvent: "afterToolCall",
          hookName: "audit",
          command: "./audit.sh",
          startedAt: "2026-07-25T00:00:00.000Z",
          durationMs: 4,
          outcome: "success",
          exitCode: 0,
        },
      },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "完成" }] },
      },
    ];

    const messages = rebuildMessages(events);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[1].role).toBe("assistant");
  });

  it("空文件返回空数组", async () => {
    const cwd = await createTempDir();
    const sessionId = "session-test-empty";

    const sessionsDir = path.join(cwd, ".agentloom", "sessions");
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(path.join(sessionsDir, `${sessionId}.jsonl`), "", "utf8");

    const result = await readSessionEvents(sessionId, { cwd });
    expect(result).toEqual([]);
  });
});
