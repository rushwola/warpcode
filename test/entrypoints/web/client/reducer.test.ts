/**
 * reducer 纯函数测试（node 环境主力测，spec §8.2）。
 * 不开 socket、不碰 DOM：同 state + 同 action 必得同输出，坏载荷不炸界面。
 */
import { describe, expect, it } from "vitest";
import { reduce } from "../../../../src/entrypoints/web/client/src/lib/reducer.js";
import {
  INITIAL_STATE,
  TAIL_LIMIT,
  type ClientAction,
  type ClientState,
} from "../../../../src/entrypoints/web/client/src/lib/state.js";
import type { HelloPayload } from "../../../../src/entrypoints/web/client/src/lib/contract.js";

/**
 * 构造业务帧 action 的小助手，seq 由调用方给定以测水位行为。
 * receivedAt 默认固定时刻（纯函数测试不碰真实时钟），时间戳专项用例显式传不同值。
 */
function frame(
  seq: number,
  event: string,
  payload: unknown,
  receivedAt = 1_700_000_000_000,
): ClientAction {
  return { type: "frame", seq, event, payload, receivedAt };
}

/** 本地乐观动作用的固定时间戳（早于帧到达时刻，便于断言认领不覆盖发送时间）。 */
const SENT_AT = 1_699_999_999_000;

/** 取指定下标的助手消息 blocks；测试构造的该下标消息必为 assistant，否则直接失败。 */
function blocksOf(state: ClientState, index = 0) {
  const message = state.messages[index];
  if (message.role !== "assistant") throw new Error(`预期 messages[${index}] 是 assistant 消息`);
  return message.blocks;
}

const HELLO: HelloPayload = { serverTs: 1, ringSize: 512, workspace: "/tmp/ws" };

describe("v2 web client reducer：turn 生命周期折叠", () => {
  it("turnStarted 建助手气泡并登记当前 turnId", () => {
    const next = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    expect(next.turn.currentTurnId).toBe("t-1");
    expect(next.messages).toHaveLength(1);
    expect(next.messages[0]).toMatchObject({
      role: "assistant",
      turnId: "t-1",
      status: "streaming",
      blocks: [],
    });
  });

  it("textDelta 向当前助手气泡追加文本（连续 delta 合并进同一个 text 块）", () => {
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(2, "textDelta", { text: "你好" }));
    state = reduce(state, frame(3, "textDelta", { text: "，世界" }));
    expect(blocksOf(state)).toEqual([{ kind: "text", text: "你好，世界" }]);
  });

  it("textDelta 坏载荷跳过折叠但仍进 tail", () => {
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(2, "textDelta", { text: 42 }));
    expect(blocksOf(state)).toEqual([]);
    expect(state.tail.map((row) => row.event)).toEqual(["turnStarted", "textDelta"]);
  });

  it("turnComplete 收尾气泡并清扫挂起权限", () => {
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(2, "permissionRequested", { requestId: "p-1", kind: "tool_confirm" }));
    expect(state.permissions).toHaveLength(1);
    state = reduce(state, frame(3, "turnComplete", { turnId: "t-1", reason: "normal" }));
    expect(state.messages[0].status).toBe("done");
    expect(state.messages[0].reason).toBe("normal");
    expect(state.turn.state).toBe("done");
    expect(state.permissions).toHaveLength(0);
  });

  it("turnAborted 与 turnError 走各自终态且都清扫权限", () => {
    let aborted = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-a" }));
    aborted = reduce(aborted, frame(2, "permissionRequested", { requestId: "p", kind: "plugin_trust" }));
    aborted = reduce(aborted, frame(3, "turnAborted", { turnId: "t-a" }));
    expect(aborted.messages[0].status).toBe("aborted");
    expect(aborted.turn.state).toBe("aborting");
    expect(aborted.permissions).toHaveLength(0);

    let errored = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-e" }));
    errored = reduce(errored, frame(2, "turnError", {
      turnId: "t-e",
      error: { name: "BoomError", message: "炸了" },
    }));
    expect(errored.messages[0].status).toBe("error");
    expect(errored.messages[0].error).toEqual({ name: "BoomError", message: "炸了" });
    expect(errored.turn.lastError).toEqual({ name: "BoomError", message: "炸了" });
  });

  it("statusChanged 窄化失败的载荷不改 turn 状态", () => {
    const next = reduce(INITIAL_STATE, frame(1, "statusChanged", { state: 99 }));
    expect(next.turn.state).toBe("unknown");
  });
});

describe("v2 web client reducer：userMessageStarted 用户文本投影", () => {
  it("回放路径：无本地乐观态时按帧重建用户气泡（刷新后用户消息不再失忆）", () => {
    const next = reduce(
      INITIAL_STATE,
      frame(1, "userMessageStarted", { turnId: "t-1", text: "读一下 README" }),
    );
    expect(next.messages).toHaveLength(1);
    expect(next.messages[0]).toMatchObject({
      localId: "user-t-1",
      turnId: "t-1",
      role: "user",
      text: "读一下 README",
      status: "done",
    });
  });

  it("实时路径：认领发送时的乐观气泡——补 turnId、置 done，绝不重复建泡", () => {
    let state = reduce(INITIAL_STATE, {
      type: "userMessageSent",
      localId: "local-1",
      text: "帮我读文件",
      createdAt: SENT_AT,
    });
    // 乐观气泡此时还没有 turnId（键不存在），帧到达后才被认领补上。
    expect(state.messages[0].turnId).toBeUndefined();
    expect(state.messages[0]).toMatchObject({ localId: "local-1", status: "pending" });

    state = reduce(state, frame(1, "userMessageStarted", { turnId: "t-1", text: "帮我读文件" }));
    expect(state.messages).toHaveLength(1);
    // localId 保持本地的：React key 不变，已挂载的 DOM 节点不会被重建。
    expect(state.messages[0]).toMatchObject({
      localId: "local-1",
      turnId: "t-1",
      role: "user",
      text: "帮我读文件",
      status: "done",
    });
  });

  it("帧序即对话序：用户帧先于 turnStarted 到达时，消息序为先用户后助手", () => {
    let state = reduce(
      INITIAL_STATE,
      frame(1, "userMessageStarted", { turnId: "t-1", text: "你好" }),
    );
    state = reduce(state, frame(2, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(3, "textDelta", { text: "在的" }));
    expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    const userMessage = state.messages[0];
    const assistantMessage = state.messages[1];
    if (userMessage.role !== "user" || assistantMessage.role !== "assistant") {
      throw new Error("角色序断言失败");
    }
    expect(userMessage.text).toBe("你好");
    expect(assistantMessage.blocks).toEqual([{ kind: "text", text: "在的" }]);
  });

  it("同一 turnId 重放不重复建泡（seq 闸门之外的第二道幂等防线）", () => {
    const payload = { turnId: "t-1", text: "再说一次" };
    let state = reduce(INITIAL_STATE, frame(1, "userMessageStarted", payload));
    state = reduce(state, frame(2, "userMessageStarted", payload));
    expect(state.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });

  it("两条相同文本的连续消息各自认领正确的乐观气泡（单 turn 互斥保证无歧义）", () => {
    let state = reduce(INITIAL_STATE, {
      type: "userMessageSent",
      localId: "local-1",
      text: "跑测试",
      createdAt: SENT_AT,
    });
    state = reduce(state, frame(1, "userMessageStarted", { turnId: "turn-1", text: "跑测试" }));
    state = reduce(state, frame(2, "turnStarted", { turnId: "turn-1" }));
    state = reduce(state, frame(3, "turnComplete", { turnId: "turn-1", reason: "normal" }));
    state = reduce(state, {
      type: "userMessageSent",
      localId: "local-2",
      text: "跑测试",
      createdAt: SENT_AT,
    });
    state = reduce(state, frame(4, "userMessageStarted", { turnId: "turn-2", text: "跑测试" }));

    const users = state.messages.filter((m) => m.role === "user");
    expect(users).toHaveLength(2);
    expect(users[0]).toMatchObject({ localId: "local-1", turnId: "turn-1" });
    expect(users[1]).toMatchObject({ localId: "local-2", turnId: "turn-2" });
  });

  it("防御：帧文本与最新乐观气泡不一致时不认领，按帧另建气泡而非错误归属", () => {
    let state = reduce(INITIAL_STATE, {
      type: "userMessageSent",
      localId: "local-1",
      text: "原始文本",
      createdAt: SENT_AT,
    });
    state = reduce(
      state,
      frame(1, "userMessageStarted", { turnId: "t-9", text: "服务端回声文本" }),
    );
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0].turnId).toBeUndefined();
    expect(state.messages[0]).toMatchObject({ localId: "local-1" });
    expect(state.messages[1]).toMatchObject({ localId: "user-t-9", turnId: "t-9", text: "服务端回声文本" });
  });

  it("坏载荷（缺 turnId/text 或类型错误）跳过折叠但仍进 tail", () => {
    const bad1 = reduce(INITIAL_STATE, frame(1, "userMessageStarted", { turnId: "t-1" }));
    expect(bad1.messages).toHaveLength(0);
    const bad2 = reduce(INITIAL_STATE, frame(2, "userMessageStarted", { text: "无 turnId" }));
    expect(bad2.messages).toHaveLength(0);
    const bad3 = reduce(INITIAL_STATE, frame(3, "userMessageStarted", { turnId: 7, text: 1 }));
    expect(bad3.messages).toHaveLength(0);
    expect(bad3.tail.map((row) => row.event)).toEqual(["userMessageStarted"]);
  });
});

describe("v2 web client reducer：消息时间戳透传", () => {
  it("turnStarted 助手消息取帧的 receivedAt 作为 createdAt", () => {
    const next = reduce(
      INITIAL_STATE,
      frame(1, "turnStarted", { turnId: "t-1" }, 1_700_000_123_456),
    );
    expect(next.messages[0].createdAt).toBe(1_700_000_123_456);
  });

  it("回放路径重建的用户消息取帧的 receivedAt", () => {
    const next = reduce(
      INITIAL_STATE,
      frame(1, "userMessageStarted", { turnId: "t-1", text: "你好" }, 1_700_000_234_567),
    );
    expect(next.messages[0].createdAt).toBe(1_700_000_234_567);
  });

  it("实时认领保留乐观气泡的发送时刻，不被帧到达时刻覆盖", () => {
    let state = reduce(INITIAL_STATE, {
      type: "userMessageSent",
      localId: "local-1",
      text: "帮我读文件",
      createdAt: SENT_AT,
    });
    // 帧的 receivedAt 刻意晚于发送时刻；认领后 createdAt 必须仍是发送时刻。
    state = reduce(
      state,
      frame(1, "userMessageStarted", { turnId: "t-1", text: "帮我读文件" }, SENT_AT + 5_000),
    );
    expect(state.messages[0].createdAt).toBe(SENT_AT);
    expect(state.messages[0]).toMatchObject({ localId: "local-1", turnId: "t-1" });
  });

  it("对话序中两条消息各自携带自己的时间戳", () => {
    let state = reduce(
      INITIAL_STATE,
      frame(1, "userMessageStarted", { turnId: "t-1", text: "你好" }, 1_000),
    );
    state = reduce(state, frame(2, "turnStarted", { turnId: "t-1" }, 2_000));
    expect(state.messages.map((m) => m.createdAt)).toEqual([1_000, 2_000]);
  });
});

describe("v2 web client reducer：工具块折叠与时间交错", () => {
  it("toolCallStarted/Finished 配对生成并完结工具块（原地 patch 不挪位）", () => {
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(2, "toolCallStarted", { toolCallId: "tc-1", name: "read_file" }));
    expect(blocksOf(state)[0]).toMatchObject({
      kind: "tool",
      call: { toolCallId: "tc-1", name: "read_file", status: "running" },
    });
    state = reduce(state, frame(3, "toolCallFinished", {
      toolCallId: "tc-1",
      isError: false,
      outputBytes: 128,
      redacted: true,
      truncated: false,
    }));
    const block = blocksOf(state)[0];
    expect(block).toMatchObject({
      kind: "tool",
      call: {
        toolCallId: "tc-1",
        status: "finished",
        isError: false,
        outputBytes: 128,
        redacted: true,
        truncated: undefined,
      },
    });
    // 块位置恒定：finished 是原地 patch，blocks 长度与次序不变（React key 稳定的前提）。
    expect(blocksOf(state)).toHaveLength(1);
  });

  it("toolCallStarted 缺字段时不建块", () => {
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(2, "toolCallStarted", { toolCallId: "tc-x" }));
    expect(blocksOf(state)).toHaveLength(0);
    expect(state.tail).toHaveLength(2);
  });

  it("toolDetail 只回填匹配 toolCallId 的工具块", () => {
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(2, "toolCallStarted", { toolCallId: "tc-1", name: "bash" }));
    state = reduce(state, { type: "toolDetail", toolCallId: "tc-1", detail: { content: "ok" } });
    const block = blocksOf(state)[0];
    if (block.kind !== "tool") throw new Error("预期 tool 块");
    expect(block.call.detail).toEqual({ content: "ok" });
    state = reduce(state, { type: "toolDetail", toolCallId: "tc-404", detail: null });
    const stillThere = blocksOf(state)[0];
    if (stillThere.kind !== "tool") throw new Error("预期 tool 块");
    expect(stillThere.call.detail).toEqual({ content: "ok" });
  });

  it("核心交错语义：text → tool → text 折叠成 [text, tool, text]，工具前后文本不拼接", () => {
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(2, "textDelta", { text: "我先读一下文件。" }));
    state = reduce(state, frame(3, "toolCallStarted", { toolCallId: "tc-1", name: "read_file" }));
    state = reduce(state, frame(4, "toolCallFinished", { toolCallId: "tc-1", isError: false }));
    state = reduce(state, frame(5, "textDelta", { text: "总结如下：……" }));

    const blocks = blocksOf(state);
    expect(blocks.map((block) => block.kind)).toEqual(["text", "tool", "text"]);
    expect(blocks[0]).toEqual({ kind: "text", text: "我先读一下文件。" });
    if (blocks[1].kind !== "tool") throw new Error("中间块应为 tool");
    expect(blocks[1].call.toolCallId).toBe("tc-1");
    expect(blocks[2]).toEqual({ kind: "text", text: "总结如下：……" });
  });

  it("连续 textDelta 合并同块；工具切断后再开新 text 块，多工具次序即事件序", () => {
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(2, "textDelta", { text: "第一段" }));
    state = reduce(state, frame(3, "textDelta", { text: "续接" }));
    state = reduce(state, frame(4, "toolCallStarted", { toolCallId: "tc-1", name: "bash" }));
    state = reduce(state, frame(5, "toolCallStarted", { toolCallId: "tc-2", name: "bash" }));
    state = reduce(state, frame(6, "textDelta", { text: "工具后的文本" }));

    const blocks = blocksOf(state);
    expect(blocks.map((block) => block.kind)).toEqual(["text", "tool", "tool", "text"]);
    expect(blocks[0]).toEqual({ kind: "text", text: "第一段续接" });
    if (blocks[1].kind !== "tool" || blocks[2].kind !== "tool") throw new Error("块序错误");
    expect(blocks[1].call.toolCallId).toBe("tc-1");
    expect(blocks[2].call.toolCallId).toBe("tc-2");
  });

  it("纯工具 turn：blocks 只有 tool 块，无 text 块", () => {
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-1" }));
    state = reduce(state, frame(2, "toolCallStarted", { toolCallId: "tc-1", name: "bash" }));
    state = reduce(state, frame(3, "toolCallFinished", { toolCallId: "tc-1", isError: true }));
    const blocks = blocksOf(state);
    expect(blocks.every((block) => block.kind === "tool")).toBe(true);
    expect(blocks).toHaveLength(1);
  });

  it("toolDetail 跨消息全局回填：历史 turn 的工具块也能被命中", () => {
    // 两个连续 turn，各自一个工具块，回填第一个 turn 的 id。
    let state = reduce(INITIAL_STATE, frame(1, "turnStarted", { turnId: "t-old" }));
    state = reduce(state, frame(2, "toolCallStarted", { toolCallId: "tc-old", name: "bash" }));
    state = reduce(state, frame(3, "turnStarted", { turnId: "t-new" }));
    state = reduce(state, frame(4, "toolCallStarted", { toolCallId: "tc-new", name: "bash" }));
    state = reduce(state, { type: "toolDetail", toolCallId: "tc-old", detail: { content: "legacy" } });

    const oldBlocks = blocksOf(state, 0);
    const newBlocks = blocksOf(state, 1);
    if (oldBlocks[0].kind !== "tool" || newBlocks[0].kind !== "tool") throw new Error("块型错误");
    expect(oldBlocks[0].call.detail).toEqual({ content: "legacy" });
    expect(newBlocks[0].call.detail).toBeUndefined();
  });
});

describe("v2 web client reducer：权限与本地动作", () => {
  it("permissionRequested 按 requestId 去重", () => {
    let state = reduce(INITIAL_STATE, frame(1, "permissionRequested", {
      requestId: "p-1",
      kind: "tool_confirm",
      tool: "bash",
    }));
    state = reduce(state, frame(2, "permissionRequested", {
      requestId: "p-1",
      kind: "tool_confirm",
      tool: "bash",
    }));
    expect(state.permissions).toHaveLength(1);
  });

  it("permissionResolved 本地撤卡", () => {
    let state = reduce(INITIAL_STATE, frame(1, "permissionRequested", {
      requestId: "p-1",
      kind: "plugin_trust",
      plugin: "x",
    }));
    state = reduce(state, { type: "permissionResolved", requestId: "p-1" });
    expect(state.permissions).toHaveLength(0);
  });

  it("userMessageSent 乐观插入用户气泡", () => {
    const next = reduce(INITIAL_STATE, {
      type: "userMessageSent",
      localId: "local-1",
      text: "帮我读文件",
      createdAt: SENT_AT,
    });
    expect(next.messages[0]).toMatchObject({
      role: "user",
      text: "帮我读文件",
      status: "pending",
      createdAt: SENT_AT,
    });
  });

  it("transportError 可设置与清除", () => {
    const errored = reduce(INITIAL_STATE, { type: "transportError", message: "409 busy" });
    expect(errored.transportError).toBe("409 busy");
    expect(reduce(errored, { type: "transportErrorCleared" }).transportError).toBeUndefined();
  });

  it("setView 做部分合并而非替换", () => {
    const next = reduce(INITIAL_STATE, { type: "setView", view: { drawer: "events" } });
    expect(next.view).toEqual({ rail: "expanded", main: "chat", drawer: "events" });
  });
});

describe("v2 web client reducer：tail 与水位", () => {
  it("每条业务帧进 tail 且 seq>0 单调取大，seq:0 不推进水位", () => {
    let state = reduce(INITIAL_STATE, frame(5, "logEntry", { msg: "a" }));
    state = reduce(state, frame(3, "logEntry", { msg: "b" }));
    expect(state.lastSeq).toBe(5);
    state = reduce(state, frame(0, "_something", {}));
    expect(state.lastSeq).toBe(5);
    expect(state.tail.map((row) => row.seq)).toEqual([5, 3, 0]);
  });

  it("tail 超 200 行丢最老行", () => {
    let state: ClientState = INITIAL_STATE;
    for (let i = 1; i <= TAIL_LIMIT + 5; i += 1) {
      state = reduce(state, frame(i, "logEntry", { i }));
    }
    expect(state.tail).toHaveLength(TAIL_LIMIT);
    expect(state.tail[0].seq).toBe(6);
    expect(state.tail[TAIL_LIMIT - 1].seq).toBe(TAIL_LIMIT + 5);
  });

  it("暂停态新帧不进 tail 但水位仍推进", () => {
    let state = reduce(INITIAL_STATE, { type: "setTailPaused", paused: true });
    state = reduce(state, frame(1, "logEntry", { msg: "x" }));
    expect(state.tail).toHaveLength(0);
    expect(state.lastSeq).toBe(1);
  });
});

describe("v2 web client reducer：快照、hello、gap 与时间线", () => {
  it("hello 按 ringSize 判定观测人体在场与否", () => {
    const present = reduce(INITIAL_STATE, { type: "hello", payload: HELLO });
    expect(present.observabilityAvailable).toBe(true);
    const absent = reduce(INITIAL_STATE, {
      type: "hello",
      payload: { ...HELLO, ringSize: null },
    });
    expect(absent.observabilityAvailable).toBe(false);
  });

  it("gap 置红态，gapResolved 复位", () => {
    const gapped = reduce(INITIAL_STATE, { type: "gap" });
    expect(gapped.gapPending).toBe(true);
    expect(reduce(gapped, { type: "gapResolved" }).gapPending).toBe(false);
  });

  it("available:false 快照只落可用性标志，不动对话面", () => {
    const next = reduce(INITIAL_STATE, { type: "snapshot", data: { available: false } });
    expect(next.observabilityAvailable).toBe(false);
    expect(next.messages).toHaveLength(0);
  });

  it("assembly/timeline/turnState 快照各自折叠", () => {
    const assembly = {
      available: true as const,
      query: "assembly" as const,
      assembly: {
        generatedAt: 1,
        plugins: [],
        meridians: [],
      },
    };
    let state = reduce(INITIAL_STATE, { type: "snapshot", data: assembly });
    expect(state.assembly).toEqual(assembly.assembly);

    const timeline = {
      available: true as const,
      query: "timeline" as const,
      timelines: [
        { turnId: "t-1", segments: [], toolRuns: [], usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      ],
    };
    state = reduce(state, { type: "snapshot", data: timeline });
    expect(state.timelines).toHaveLength(1);

    const turnState = {
      available: true as const,
      query: "turnState" as const,
      turn: { state: "idle" as const },
    };
    state = reduce(state, { type: "snapshot", data: turnState });
    expect(state.turn.state).toBe("idle");
  });

  it("turnTimeline 同 turnId 整组替换", () => {
    const payload1 = { turnId: "t-1", segments: [{ meridian: "m", slot: "s1", durationMs: 1 }], toolRuns: [] };
    const payload2 = { turnId: "t-1", segments: [{ meridian: "m", slot: "s2", durationMs: 2 }], toolRuns: [] };
    let state = reduce(INITIAL_STATE, frame(1, "turnTimeline", payload1));
    state = reduce(state, frame(2, "turnTimeline", payload2));
    expect(state.timelines).toHaveLength(1);
    expect(state.timelines[0].segments[0].slot).toBe("s2");
  });

  it("未知事件与 null 载荷不炸，统一留痕 tail", () => {
    expect(() => reduce(INITIAL_STATE, frame(1, "futureEvent", null))).not.toThrow();
    const next = reduce(INITIAL_STATE, frame(1, "futureEvent", null));
    expect(next.tail[0].event).toBe("futureEvent");
  });

  it("pluginEvent 合法信封进专用留痕，坏信封只进 tail", () => {
    let state = reduce(INITIAL_STATE, frame(1, "pluginEvent", {
      plugin: "demo",
      kind: "ping",
      payload: { n: 1 },
    }));
    expect(state.pluginEvents).toEqual([{ plugin: "demo", kind: "ping", payload: { n: 1 } }]);

    state = reduce(state, frame(2, "pluginEvent", { plugin: "demo" }));
    expect(state.pluginEvents).toHaveLength(1);
    expect(state.tail.map((row) => row.event)).toEqual(["pluginEvent", "pluginEvent"]);
  });

  it("pluginEvent 留痕超 50 条丢最老信封", () => {
    let state: ClientState = INITIAL_STATE;
    for (let i = 1; i <= 55; i += 1) {
      state = reduce(state, frame(i, "pluginEvent", { plugin: "p", kind: "k", payload: { i } }));
    }
    expect(state.pluginEvents).toHaveLength(50);
    expect((state.pluginEvents[0].payload as { i: number }).i).toBe(6);
  });
});

describe("v2 web client reducer：β3 构建结果与 client 半表", () => {
  it("pluginBuildResult 按插件名覆盖折叠，诊断与字节数透传", () => {
    let state = reduce(
      INITIAL_STATE,
      frame(1, "pluginBuildResult", {
        requestId: "b1",
        name: "demo",
        ok: false,
        diagnostics: [{ file: "index.ts", line: 2, column: 3, text: "语法错", target: "host" }],
        targets: ["host"],
      }),
    );
    expect(state.buildResults.demo).toMatchObject({ requestId: "b1", ok: false });

    // 同名第二次构建：整组覆盖而非 append，环回放重放也是同值覆盖。
    state = reduce(
      state,
      frame(2, "pluginBuildResult", {
        requestId: "b2",
        name: "demo",
        ok: true,
        diagnostics: [],
        targets: ["host", "client"],
        bundleBytes: { host: 10, client: 20 },
      }),
    );
    expect(Object.keys(state.buildResults)).toHaveLength(1);
    expect(state.buildResults.demo?.requestId).toBe("b2");
    expect(state.buildResults.demo?.bundleBytes).toEqual({ host: 10, client: 20 });

    // 不同插件各自一条。
    state = reduce(
      state,
      frame(3, "pluginBuildResult", {
        requestId: "b3",
        name: "other",
        ok: true,
        diagnostics: [],
        targets: ["host"],
      }),
    );
    expect(Object.keys(state.buildResults)).toHaveLength(2);
  });

  it("pluginBuildResult 坏载荷只进 tail 不建表，坏诊断与坏 target 被过滤", () => {
    const bad = reduce(
      INITIAL_STATE,
      frame(1, "pluginBuildResult", { requestId: "b1", name: "demo" }),
    );
    expect(bad.buildResults).toEqual({});
    expect(bad.tail[0].event).toBe("pluginBuildResult");

    const mixed = reduce(
      INITIAL_STATE,
      frame(1, "pluginBuildResult", {
        requestId: "b1",
        name: "demo",
        ok: false,
        diagnostics: [
          { file: "index.ts", line: 1, column: 1, text: "好诊断", target: "host" },
          { file: 5, line: 1, column: 1, text: "坏诊断", target: "host" },
        ],
        targets: ["host", "weird"],
      }),
    );
    expect(mixed.buildResults.demo?.diagnostics).toHaveLength(1);
    expect(mixed.buildResults.demo?.diagnostics[0].text).toBe("好诊断");
    expect(mixed.buildResults.demo?.targets).toEqual(["host"]);
  });

  it("pluginLoaded 的 client 半按 name 幂等覆盖，host-only 装载清同名旧条目", () => {
    let state = reduce(
      INITIAL_STATE,
      frame(1, "pluginLoaded", {
        name: "demo",
        ref: "file:demo",
        client: { entry: "client/index.tsx", artifactHash: "h1" },
      }),
    );
    expect(state.clientPlugins.demo).toEqual({
      name: "demo",
      ref: "file:demo",
      client: { entry: "client/index.tsx", artifactHash: "h1" },
    });

    // 同帧重放（环回放/重连）不产生第二条。
    state = reduce(
      state,
      frame(2, "pluginLoaded", {
        name: "demo",
        ref: "file:demo",
        client: { entry: "client/index.tsx", artifactHash: "h1" },
      }),
    );
    expect(Object.keys(state.clientPlugins)).toHaveLength(1);

    // 改码重建后新 hash 覆盖旧条目。
    state = reduce(
      state,
      frame(3, "pluginLoaded", {
        name: "demo",
        ref: "file:demo",
        client: { entry: "client/index.tsx", artifactHash: "h2" },
      }),
    );
    expect(state.clientPlugins.demo?.client.artifactHash).toBe("h2");

    // 双半 reload 成 host-only：旧条目必须清掉，防止 iframe 挂失效构件。
    state = reduce(state, frame(4, "pluginLoaded", { name: "demo", ref: "file:demo" }));
    expect(state.clientPlugins.demo).toBeUndefined();
  });

  it("pluginUnloaded 清 client 半条目；无条目可删时保留原表引用", () => {
    let state = reduce(
      INITIAL_STATE,
      frame(1, "pluginLoaded", {
        name: "demo",
        ref: "file:demo",
        client: { entry: "c", artifactHash: "h" },
      }),
    );
    const tableBefore = state.clientPlugins;
    state = reduce(
      state,
      frame(2, "pluginUnloaded", { name: "host-only", ref: "file:host-only" }),
    );
    // host-only 插件本来就不在表里：嵌套表引用不变，不产生无意义的新对象。
    expect(state.clientPlugins).toBe(tableBefore);

    state = reduce(
      state,
      frame(3, "pluginUnloaded", { name: "demo", ref: "file:demo" }),
    );
    expect(state.clientPlugins).toEqual({});
  });

  it("pluginLoaded/pluginUnloaded 坏载荷只留 tail，不动两张表", () => {
    const badLoaded = reduce(INITIAL_STATE, frame(1, "pluginLoaded", { ref: "file:demo" }));
    expect(badLoaded.clientPlugins).toEqual({});
    const badUnloaded = reduce(INITIAL_STATE, frame(2, "pluginUnloaded", {}));
    expect(badUnloaded.clientPlugins).toEqual({});
    expect(badUnloaded.tail[0].event).toBe("pluginUnloaded");
  });
});
