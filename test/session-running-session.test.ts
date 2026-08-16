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

describe("RunningSession MCP deferred 工具加载状态", () => {
  it("markMcpToolsLoaded 幂等，getLoadedMcpTools 返回副本", () => {
    const session = new RunningSession(
      "s1", noopLog(), 0, { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      "/tmp",
    );
    expect(session.getLoadedMcpTools()).toEqual([]);

    session.markMcpToolsLoaded(["mcp__s__a", "mcp__s__b"]);
    session.markMcpToolsLoaded(["mcp__s__a"]); // 重复，幂等
    expect(session.getLoadedMcpTools().sort()).toEqual(["mcp__s__a", "mcp__s__b"]);

    // 返回副本，外部 mutate 不影响内部状态。
    const got = session.getLoadedMcpTools();
    got.push("mcp__s__evil");
    expect(session.getLoadedMcpTools()).not.toContain("mcp__s__evil");
  });

  it("unloadMcpToolsByPrefix 只清该前缀的已加载工具，返回被清名单", () => {
    const session = new RunningSession(
      "s1", noopLog(), 0, { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      "/tmp",
    );
    session.markMcpToolsLoaded([
      "mcp__gh__a", "mcp__gh__b", "mcp__linear__c", "read_file",
    ]);

    const removed = session.unloadMcpToolsByPrefix("mcp__gh").sort();
    expect(removed).toEqual(["mcp__gh__a", "mcp__gh__b"]);
    expect(session.getLoadedMcpTools().sort()).toEqual(["mcp__linear__c", "read_file"]);

    // 对不存在前缀幂等。
    expect(session.unloadMcpToolsByPrefix("mcp__nope")).toEqual([]);
  });

  it("recordTurn 把 loadedMcpTools 写进 metadata", async () => {
    const cwd = await makeCwd();
    const session = await makeSession(cwd);
    session.markMcpToolsLoaded(["mcp__s__a", "mcp__s__b"]);
    await session.recordTurn();

    const meta = await readSessionMetadata("s1", { cwd });
    expect(meta?.loadedMcpTools?.sort()).toEqual(["mcp__s__a", "mcp__s__b"]);
  });

  it("构造期 initialLoadedMcpTools 恢复已加载集合", () => {
    const session = new RunningSession(
      "s1", noopLog(), 3, { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      "/tmp", [], ["mcp__s__a"],
    );
    expect(session.getLoadedMcpTools()).toEqual(["mcp__s__a"]);
  });
});
