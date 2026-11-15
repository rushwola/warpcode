/**
 * base 中脉六段默认实现：洋葱执行序、消息落桶、投影发射、
 * xing 工具调用 loud fail、mou 流错误转抛、abort 收敛与防御性报错。
 */
import { describe, expect, it } from "vitest";
import type { LlmMessage, LlmUsage } from "../../../src/llm/provider.js";
import { MeridianAbortError } from "../../../src/v2/kernel/index.js";
import { makeBaseHarness } from "../support/base-harness.js";
import { createFakeLlm, GATE, textScript } from "../support/fake-llm.js";

const USAGE: LlmUsage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

function assistantMessage(text: string): LlmMessage {
  return { id: "msg-assistant-1", role: "assistant", content: [{ type: "text", text }] };
}

/** 等若干微任务，确保假流的异步生成器走到 GATE 挂起点。 */
const tick = async (times = 3): Promise<void> => {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
};

describe("v2 base 中脉 六段默认实现", () => {
  it("纯文本 turn：六段按拓扑序执行，消息入 sessions，textDelta/usage 投影，signal 透传", async () => {
    const harness = await makeBaseHarness();
    try {
      const fake = createFakeLlm(
        textScript({
          textChunks: ["hello ", "world"],
          message: assistantMessage("hello world"),
          usage: USAGE,
        }),
      );
      await harness.mountLlm(fake.zang);

      const entered: string[] = [];
      harness.kernel.events.subscribe("meridian:segment:enter", (p) => entered.push(p.slot));
      const deltas: string[] = [];
      harness.projection.subscribe("textDelta", (p) => deltas.push(p.text));
      const usages: LlmUsage[] = [];
      harness.projection.subscribe("usage", (p) => usages.push(p.usage));

      const { qi, handle, ac } = await harness.makeQi("你好");
      try {
        await harness.kernel.runMeridian("central", qi);
      } finally {
        handle.release();
      }

      // 洋葱链上的段体进入序必须与 defineMeridian 拓扑完全一致。
      expect(entered).toEqual(["ru", "cai", "mou", "xing", "fu", "he"]);
      // abort 信号穿透到 llm 脏腑的 streamChat。
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0].signal).toBe(ac.signal);
      // text_delta 边收边投影，两 chunk 两条事件。
      expect(deltas).toEqual(["hello ", "world"]);
      expect(usages).toEqual([USAGE]);
      // ru/fu 各落一条消息；气上消息与 sessions 桶内容一致。
      expect(qi.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(harness.sessions.getMessages(qi.turn.id)).toEqual(qi.messages);
      expect(qi.decision?.textDeltaCompleted).toBe(true);
      expect(qi.decision?.toolCalls).toEqual([]);
      expect(qi.lastUsage).toEqual(USAGE);
    } finally {
      await harness.cleanup();
    }
  });

  it("xing 段遇 tool_calls loud fail，fu/he 不执行、不投影 usage", async () => {
    const harness = await makeBaseHarness();
    try {
      const toolCall = {
        type: "tool_call" as const,
        id: "tc-1",
        name: "read_file",
        input: { path: "a.txt" },
      };
      const fake = createFakeLlm([
        { type: "tool_call_done", toolCall },
        { type: "message_done", message: { role: "assistant", content: [toolCall] } },
      ]);
      await harness.mountLlm(fake.zang);

      let usageCount = 0;
      harness.projection.subscribe("usage", () => usageCount++);
      const { qi, handle } = await harness.makeQi("读个文件");
      try {
        await expect(harness.kernel.runMeridian("central", qi)).rejects.toThrow(/α2 无工具脉/);
      } finally {
        handle.release();
      }

      // fu 未执行：sessions 里只有 ru 落的 user 消息，assistant 消息不复归历史。
      expect(harness.sessions.getMessages(qi.turn.id).map((m) => m.role)).toEqual(["user"]);
      expect(usageCount).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it("mou 段把流 error 事件显式转抛，turn 不假成功", async () => {
    const harness = await makeBaseHarness();
    try {
      const streamError = new Error("上游 500");
      const fake = createFakeLlm([
        { type: "text_delta", text: "partial" },
        { type: "error", error: streamError },
      ]);
      await harness.mountLlm(fake.zang);

      const { qi, handle } = await harness.makeQi("触发错误");
      try {
        await expect(harness.kernel.runMeridian("central", qi)).rejects.toBe(streamError);
      } finally {
        handle.release();
      }
      // 出错后 decision 不应被写入，fu 没有产物可消费。
      expect(qi.decision).toBeUndefined();
    } finally {
      await harness.cleanup();
    }
  });

  it("流中途 abort：门闸随信号解除，mou 收敛为 MeridianAbortError", async () => {
    const harness = await makeBaseHarness();
    try {
      const fake = createFakeLlm([{ type: "text_delta", text: "partial" }, GATE]);
      await harness.mountLlm(fake.zang);

      const deltas: string[] = [];
      harness.projection.subscribe("textDelta", (p) => deltas.push(p.text));

      const { qi, handle, ac } = await harness.makeQi("中断我");
      const running = harness.kernel.runMeridian("central", qi);
      await tick(); // 让生成器消费掉首个事件并挂在 GATE 上。
      ac.abort();

      try {
        await expect(running).rejects.toBeInstanceOf(MeridianAbortError);
      } finally {
        handle.release();
      }
      // 中断前已产出的文本投影仍然送达，但没有完整消息落 sessions。
      expect(deltas).toEqual(["partial"]);
      expect(harness.sessions.getMessages(qi.turn.id).map((m) => m.role)).toEqual(["user"]);
    } finally {
      await harness.cleanup();
    }
  });

  it("流结束却没有 message_done 时 loud fail，不伪造 decision", async () => {
    const harness = await makeBaseHarness();
    try {
      const fake = createFakeLlm([{ type: "text_delta", text: "only text" }]);
      await harness.mountLlm(fake.zang);

      const { qi, handle } = await harness.makeQi("残缺流");
      try {
        await expect(harness.kernel.runMeridian("central", qi)).rejects.toThrow(
          /message_done/,
        );
      } finally {
        handle.release();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it("ru 段缺 userText 时 loud fail，不产生空用户消息", async () => {
    const harness = await makeBaseHarness();
    try {
      const fake = createFakeLlm(textScript({ message: assistantMessage("x") }));
      await harness.mountLlm(fake.zang);

      const { qi, handle } = await harness.makeQi(); // 不传 userText
      try {
        await expect(harness.kernel.runMeridian("central", qi)).rejects.toThrow(/userText/);
      } finally {
        handle.release();
      }
      expect(harness.sessions.list()).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });
});
