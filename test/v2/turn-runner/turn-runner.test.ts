/**
 * turnRunner 驱动：turn 生命周期事件序列、单 turn 互斥、abort 三分流、
 * step 空转保护、错误双路投递与快照句柄释放（flightCount 归零）。
 */
import { describe, expect, it } from "vitest";
import type { LlmMessage, LlmUsage } from "../../../src/llm/provider.js";
import { RuntimeBusyError, StepLimitError } from "../../../src/v2/contract/errors.js";
import {
  createTurnRunnerPlugin,
  type TurnRunnerZang,
} from "../../../src/v2/plugins/turn-runner/index.js";
import type { BaseHarness } from "../support/base-harness.js";
import { makeBaseHarness } from "../support/base-harness.js";
import { createFakeLlm, GATE, textScript } from "../support/fake-llm.js";

const USAGE: LlmUsage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };

function assistantMessage(text: string): LlmMessage {
  return { id: "msg-a", role: "assistant", content: [{ type: "text", text }] };
}

/**
 * 有界等待 fake llm 真正收到请求。
 * turn-runner 在流之前还有 preheat 链（多个 await 跳），固定 tick 数不可靠，
 * 直接以"请求已发出"为进展条件，确保 abort 打在流中途而不是 preheat 期。
 */
async function waitForStreamStart(fake: { requests: unknown[] }): Promise<void> {
  for (let i = 0; i < 200 && fake.requests.length === 0; i += 1) {
    await Promise.resolve();
  }
  expect(fake.requests.length).toBe(1);
}

interface CollectedEvent {
  event: string;
  payload: unknown;
}

/** 订阅 turn 一族投影事件，按到达顺序留痕。 */
function collectEvents(harness: BaseHarness): CollectedEvent[] {
  const events: CollectedEvent[] = [];
  const names = [
    "userMessageStarted",
    "turnStarted",
    "statusChanged",
    "textDelta",
    "usage",
    "turnComplete",
    "turnAborted",
    "turnError",
  ] as const;
  for (const name of names) {
    // payload 用 unknown 接收：通用处理器对任何具体 payload 类型都可赋值。
    harness.projection.subscribe(name, (payload: unknown) => events.push({ event: name, payload }));
  }
  return events;
}

async function mountRunner(harness: BaseHarness, maxSteps?: number): Promise<TurnRunnerZang> {
  await harness.mountExtra(createTurnRunnerPlugin({ kernel: harness.kernel, maxSteps }));
  // 与生产同序：先预热再经快照定位器取脏腑。
  await harness.kernel.preheat("turnRunner");
  const snap = harness.kernel.snapshot();
  try {
    return snap.zang.turnRunner as TurnRunnerZang;
  } finally {
    snap.release();
  }
}

describe("v2 turnRunner turn 生命周期", () => {
  it("正常 turn：完整事件序列、sessions 落两条消息、turnId 单调、收尾复位", async () => {
    const harness = await makeBaseHarness();
    try {
      const fake = createFakeLlm(
        textScript({ textChunks: ["hello"], message: assistantMessage("hello"), usage: USAGE }),
      );
      await harness.mountLlm(fake.zang);
      const runner = await mountRunner(harness);
      const events = collectEvents(harness);

      await runner.runTurn("第一句");
      // 同一 runner 内 seq 单调，第二个 turn  id 为 turn-2。
      await runner.runTurn("第二句");

      expect(events.map((e) => e.event)).toEqual([
        "userMessageStarted",
        "turnStarted",
        "statusChanged",
        "textDelta",
        "usage",
        "statusChanged",
        "turnComplete",
        "userMessageStarted",
        "turnStarted",
        "statusChanged",
        "textDelta",
        "usage",
        "statusChanged",
        "turnComplete",
      ]);
      // 新帧领头且携带用户原文：这是刷新后重建用户气泡的唯一数据来源。
      expect(events[0].payload).toEqual({ turnId: "turn-1", text: "第一句" });
      expect(events[1].payload).toEqual({ turnId: "turn-1" });
      expect(events[2].payload).toEqual({ state: "running" });
      expect(events[6].payload).toEqual({ turnId: "turn-1", reason: "normal" });
      expect(events[7].payload).toEqual({ turnId: "turn-2", text: "第二句" });
      expect(events[8].payload).toEqual({ turnId: "turn-2" });

      expect(harness.sessions.getMessages("turn-1").map((m) => m.role)).toEqual([
        "user",
        "assistant",
      ]);
      expect(runner.active).toBe(false);
      // 每次 runMeridian 的 flight 都已 release，句柄释放后无在飞计数。
      expect(harness.kernel.flightCount).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it("turn 在飞时再发指令：同步拒绝 RuntimeBusyError，不排队", async () => {
    const harness = await makeBaseHarness();
    try {
      // GATE 在前：放开前流一直挂着，第一个 turn 稳定处于 running。
      const fake = createFakeLlm([
        GATE,
        ...textScript({ message: assistantMessage("ok") }),
      ]);
      await harness.mountLlm(fake.zang);
      const runner = await mountRunner(harness);

      const first = runner.runTurn("在飞");
      await waitForStreamStart(fake);
      expect(runner.active).toBe(true);

      await expect(runner.runTurn("插队")).rejects.toBeInstanceOf(RuntimeBusyError);

      fake.resolveGate();
      await first; // 第一个 turn 不受影响，正常收尾。
      expect(runner.active).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it("abortTurn：收敛为 turnAborted（无 turnError），互斥释放后可开新 turn", async () => {
    const harness = await makeBaseHarness();
    try {
      const fake = createFakeLlm([{ type: "text_delta", text: "partial" }, GATE]);
      await harness.mountLlm(fake.zang);
      const runner = await mountRunner(harness);
      const events = collectEvents(harness);

      const running = runner.runTurn("中断我");
      await waitForStreamStart(fake);
      runner.abortTurn();
      await running;

      expect(events.some((e) => e.event === "turnAborted")).toBe(true);
      expect(events.some((e) => e.event === "turnError")).toBe(false);
      expect(events).toContainEqual({ event: "turnAborted", payload: { turnId: "turn-1" } });
      expect(runner.active).toBe(false);
      expect(harness.kernel.flightCount).toBe(0);

      // 注意 abort 只经 waitForAbort 放行了第一次竞速，gate promise 本身仍 pending，
      // 第二个 turn 复用同一 fake，必须先显式放开 gate，否则新信号未 abort 会永久挂起。
      fake.resolveGate();
      // 第二个 turn 能启动即证明互斥位复位；脚本无 message_done，
      // mou 会以"流不完整"拒绝，正好验证错误双路投递。
      await expect(runner.runTurn("再试一次")).rejects.toThrow(/message_done/);
      expect(events).toContainEqual({ event: "turnStarted", payload: { turnId: "turn-2" } });
    } finally {
      await harness.cleanup();
    }
  });

  it("step 上限：replaceSegment 放行 tool_calls 后空转，超限收 step-limit", async () => {
    const harness = await makeBaseHarness();
    try {
      const toolCall = {
        type: "tool_call" as const,
        id: "tc-1",
        name: "ghost_tool",
        input: {},
      };
      const fake = createFakeLlm([
        { type: "tool_call_done", toolCall },
        { type: "message_done", message: { role: "assistant", content: [toolCall] } },
      ]);
      await harness.mountLlm(fake.zang);

      // 换掉 xing 的 loud-fail 兜底：α3 工具脉的接管方式在此提前演练。
      const replacePlugin = harness.kernel.createPlugin("test-xing-noop", (ctx) => {
        ctx.replaceSegment("central", "xing", () => {});
      });
      await harness.mountExtra(replacePlugin);

      const runner = await mountRunner(harness, 3);
      const events = collectEvents(harness);
      const runStarts: string[] = [];
      harness.kernel.events.subscribe("meridian:run:start", (p) => runStarts.push(p.meridian));

      await runner.runTurn("空转吧");

      // 跑满 3 遍中脉，第 4 步在 runMeridian 之前即被上限拦截。
      expect(runStarts).toEqual(["central", "central", "central"]);
      expect(events).toContainEqual({
        event: "turnComplete",
        payload: { turnId: "turn-1", reason: "step-limit" },
      });
      expect(events.some((e) => e.event === "turnError")).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it("条件预热：tools 脏腑存在时被纳入 preheat 名单（缺失分支由本文件其余用例覆盖）", async () => {
    const harness = await makeBaseHarness();
    try {
      let constructed = false;
      await harness.mountExtra(
        harness.kernel.createPlugin("test-tools-preheat", (ctx) => {
          ctx.service("tools", () => {
            // 工厂被调用即证明 turnRunner 的条件名单命中了 "tools"。
            constructed = true;
            return {
              schemas: async () => [],
              list: async () => [],
              get: async () => undefined,
            };
          });
        }),
      );
      const fake = createFakeLlm(textScript({ message: assistantMessage("ok") }));
      await harness.mountLlm(fake.zang);
      const runner = await mountRunner(harness);

      await runner.runTurn("预热我");

      expect(constructed).toBe(true);
      // 条件预热不改变既有三键路径，turn 正常收尾、互斥复位。
      expect(runner.active).toBe(false);
      expect(harness.kernel.flightCount).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it("流错误：投影 turnError 并回抛同一错误，收口后互斥复位；StepLimitError 形状", async () => {
    const harness = await makeBaseHarness();
    try {
      const streamError = new Error("上游炸了");
      const fake = createFakeLlm([{ type: "error", error: streamError }]);
      await harness.mountLlm(fake.zang);
      const runner = await mountRunner(harness);
      const events = collectEvents(harness);

      // 两条错误通道分工：rejection 回抛同一个 Error 实例（程序化调用方可 instanceof），
      // 投影事件走 JSON 安全归一化副本（β2 起要过 HTTP/WS 导线，Error 不可序列化）。
      await expect(runner.runTurn("触发错误")).rejects.toBe(streamError);
      expect(events).toContainEqual({
        event: "turnError",
        payload: {
          turnId: "turn-1",
          error: { name: "Error", message: "上游炸了" },
        },
      });
      expect(events.some((e) => e.event === "turnComplete")).toBe(false);

      // 错误收口后互斥同样复位，新 turn 可正常进入。
      expect(runner.active).toBe(false);
      // 错误类自身形状（放这里顺带覆盖，避免单开一个文件）。
      expect(new StepLimitError(20).limit).toBe(20);
      expect(new StepLimitError(20).name).toBe("StepLimitError");
    } finally {
      await harness.cleanup();
    }
  });
});
