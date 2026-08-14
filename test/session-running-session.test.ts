/**
 * RunningSession 持久化行为测试。
 *
 * 重点覆盖 v0.21 的"模型切换延迟刷盘"：下拉切模型只 append JSONL 审计事件，
 * metadata 文件等到本轮 recordTurn() 或关闭时 flush，避免每点一下就整文件重写。
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { RunningSession } from "../src/session/running-session.js";
import {
  writeSessionMetadata,
  readSessionMetadata,
} from "../src/persistence/session-metadata.js";
import type { SessionLog } from "../src/persistence/session-log.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function makeCwd(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-running-"));
  tempDirs.push(dir);
  return dir;
}

function noopLog(): SessionLog {
  return { id: "s1", filePath: "", write: async () => {}, close: async () => {} };
}

async function makeSession(cwd: string, sessionId = "s1"): Promise<RunningSession> {
  await writeSessionMetadata(sessionId, {
    name: null,
    provider: "alpha",
    model: "model-a",
    modelRef: "alpha/model-a",
    turnCount: 0,
  }, { cwd });
  return new RunningSession(sessionId, noopLog(), 0, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, cwd, []);
}

describe("RunningSession 模型元数据延迟刷盘", () => {
  it("recordModelSwitch 不立刻写 metadata，但 recordTurn 时顺带 flush", async () => {
    const cwd = await makeCwd();
    const session = await makeSession(cwd);

    await session.recordModelSwitch({
      ref: "beta/model-b",
      providerId: "beta",
      modelId: "model-b",
      reason: "user_command",
    });

    // 切换后立刻读：metadata 仍是旧模型（尚未 flush，只 append 了 JSONL 审计）。
    let meta = await readSessionMetadata("s1", { cwd });
    expect(meta?.modelRef).toBe("alpha/model-a");

    await session.recordTurn();

    // 本轮结束：模型元数据随 turnCount 一起落盘。
    meta = await readSessionMetadata("s1", { cwd });
    expect(meta?.provider).toBe("beta");
    expect(meta?.model).toBe("model-b");
    expect(meta?.modelRef).toBe("beta/model-b");
    expect(meta?.turnCount).toBe(1);
  });

  it("flushPendingModelMeta 兜底写入（切了模型但没再发一轮就关闭）", async () => {
    const cwd = await makeCwd();
    const session = await makeSession(cwd);

    await session.recordModelSwitch({
      ref: "beta/model-b",
      providerId: "beta",
      modelId: "model-b",
      reason: "user_command",
    });
    await session.flushPendingModelMeta();

    const meta = await readSessionMetadata("s1", { cwd });
    expect(meta?.modelRef).toBe("beta/model-b");

    // 无 pending 时重复调用是空操作（不写盘、不报错）。
    await expect(session.flushPendingModelMeta()).resolves.toBeUndefined();
  });
});
