import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createSessionLog } from "../src/persistence/session-log.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("session log", () => {
  it("writes lifecycle events and LlmMessage events as JSONL", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "loopforge-session-log-"));
    tempDirs.push(cwd);

    const log = await createSessionLog({
      cwd,
      now: () => new Date("2026-06-07T00:00:00.000Z"),
    });

    await log.write({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "你好" }],
      },
    });
    await log.write({
      type: "session_end",
      id: log.id,
      endedAt: "2026-06-07T00:00:01.000Z",
    });
    await log.close();

    const file = await readFile(log.filePath, "utf8");
    const events = file
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });

    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ type: "session_start", id: log.id });
    expect(events[1]).toEqual({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "你好" }],
      },
    });
    expect(events[2]).toMatchObject({ type: "session_end", id: log.id });
  });
});
