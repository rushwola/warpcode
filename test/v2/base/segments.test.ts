/**
 * base 中脉六段默认实现：洋葱执行序、消息落桶、投影发射、
 * xing 工具调用 loud fail、mou 流错误转抛、abort 收敛与防御性报错。
 */
import { describe, expect, it } from "vitest";
import type {
  LlmMessage,
  LlmToolDefinition,
  LlmToolResultContent,
  LlmUsage,
} from "../../../src/llm/provider.js";
import { MeridianAbortError } from "../../../src/v2/kernel/index.js";
import type { ToolOutcome } from "../../../src/v2/contract/qi.js";
import { makeBaseHarness } from "../support/base-harness.js";
import { createFakeLlm, GATE, textScript } from "../support/fake-llm.js";
import { fuSegment } from "../../../src/v2/plugins/base/segments/fu.js";
import { ruSegment } from "../../../src/v2/plugins/base/segments/ru.js";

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
      // 无 tools 脏腑的 α2 人体：协议轨缺省，请求与 α2 逐字节一致。
      expect(fake.requests[0].tools).toBeUndefined();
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

  it("ru 续跑幂等（α3）：step.index>1 时直接返回，不重复封 user 消息", async () => {
    const harness = await makeBaseHarness();
    try {
      // makeQi 的预热面包含 llm；本用例只直调 ru 段，挂空脚本假 llm 满足装配即可。
      await harness.mountLlm(createFakeLlm([]).zang);
      const { qi, handle } = await harness.makeQi("只封一次");
      try {
        // 首 step（驱动造气后 index=0，首遍中脉前自增为 1；这里直接调段体模拟）。
        qi.step.index = 1;
        ruSegment(qi);
        expect(harness.sessions.getMessages(qi.turn.id)).toHaveLength(1);
        expect(qi.userText).toBeUndefined(); // 封消息后原文即清空

        // 续跑 step：即使旁路重新写入 userText，阈值也会挡住重复封装。
        qi.step.index = 2;
        qi.userText = "只封一次";
        ruSegment(qi);
        expect(harness.sessions.getMessages(qi.turn.id)).toHaveLength(1);
      } finally {
        handle.release();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it("mou 协议轨：tools 脏腑存在且 schema 非空时透传 streamChat，缺省时请求不带 tools", async () => {
    const harness = await makeBaseHarness();
    try {
      const schemas: LlmToolDefinition[] = [
        { name: "echo", description: "回显", inputSchema: { type: "object", properties: {} } },
      ];
      // 只实现 mou 实际读取的 schemas()：base 按结构性窄视图消费，不依赖工具脉类型。
      await harness.mountExtra(
        harness.kernel.createPlugin("test-tools-zang", (ctx) => {
          ctx.service("tools", () => ({
            schemas: async () => schemas,
            list: async () => [],
            get: async () => undefined,
          }));
        }),
      );
      const fake = createFakeLlm(
        textScript({ message: assistantMessage("ok") }),
      );
      await harness.mountLlm(fake.zang);
      // locator.try 只读已构造实例（不触发懒构造）：生产由 turnRunner 条件预热，
      // 直调中脉的单测需显式 preheat，否则 try("tools") 恒为 undefined。
      await harness.kernel.preheat("tools");

      const { qi, handle } = await harness.makeQi("带工具");
      try {
        await harness.kernel.runMeridian("central", qi);
      } finally {
        handle.release();
      }

      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0].tools).toEqual(schemas);
    } finally {
      await harness.cleanup();
    }
  });

  it("mou 协议轨：tools 脏腑返回空数组时不传 tools（空 tools 在兼容 provider 处语义不一）", async () => {
    const harness = await makeBaseHarness();
    try {
      await harness.mountExtra(
        harness.kernel.createPlugin("test-tools-empty", (ctx) => {
          ctx.service("tools", () => ({
            schemas: async () => [],
            list: async () => [],
            get: async () => undefined,
          }));
        }),
      );
      const fake = createFakeLlm(
        textScript({ message: assistantMessage("ok") }),
      );
      await harness.mountLlm(fake.zang);
      // 同样先预热：让 try("tools") 真正命中，本用例验证的才是"空数组不传"而非"读不到脏腑"。
      await harness.kernel.preheat("tools");

      const { qi, handle } = await harness.makeQi("空工具表");
      try {
        await harness.kernel.runMeridian("central", qi);
      } finally {
        handle.release();
      }

      expect(fake.requests[0].tools).toBeUndefined();
    } finally {
      await harness.cleanup();
    }
  });

  it("v2.1-L1 persona 模型覆盖：qi.persona.llm.model 透传给 streamChat，无 persona 时为 undefined", async () => {
    const harness = await makeBaseHarness();
    try {
      const fake = createFakeLlm(textScript({ message: assistantMessage("ok") }));
      await harness.mountLlm(fake.zang);

      // 带 persona 的 qi：mou 必须把模型选择透传，其余请求形状不变。
      const withPersona = await harness.makeQi("用指定模型");
      withPersona.qi.persona = {
        llm: { providerId: "openai", model: "persona-model-x" },
      };
      try {
        await harness.kernel.runMeridian("central", withPersona.qi);
      } finally {
        withPersona.handle.release();
      }
      expect(fake.requests[0].model).toBe("persona-model-x");

      // 无 persona 的 v2.0 路径：opts.model 缺省，由 llm 脏腑回退 config。
      const plain = await harness.makeQi("默认模型");
      try {
        await harness.kernel.runMeridian("central", plain.qi);
      } finally {
        plain.handle.release();
      }
      expect(fake.requests[1].model).toBeUndefined();
    } finally {
      await harness.cleanup();
    }
  });

  it("fu 折回工具结果（α3）：role=user 单消息多 tool_result 块，落桶后清空 results", async () => {
    const harness = await makeBaseHarness();
    try {
      // 同上：满足 makeQi 的 llm 预热面，本用例只直调 fu 段，不会真的请求模型。
      await harness.mountLlm(createFakeLlm([]).zang);
      const { qi, handle } = await harness.makeQi();
      try {
        const assistant: LlmMessage = {
          id: "msg-assistant-tool",
          role: "assistant",
          content: [
            { type: "tool_call", id: "tc-1", name: "echo", input: { text: "a" } },
            { type: "tool_call", id: "tc-2", name: "echo", input: { text: "b" } },
          ],
        };
        qi.decision = { message: assistant, toolCalls: [], textDeltaCompleted: true };
        const outcomes: ToolOutcome[] = [
          { toolCallId: "tc-1", name: "echo", content: "ok-a" },
          {
            toolCallId: "tc-2",
            name: "echo",
            content: "boom",
            isError: true,
            metadata: { reason: "execute_exception" },
          },
        ];
        qi.results = outcomes;

        fuSegment(qi);

        // assistant + 折回 user 两条消息，折回块按 outcomes 顺序逐 id 配对。
        const stored = harness.sessions.getMessages(qi.turn.id);
        expect(stored.map((m) => m.role)).toEqual(["assistant", "user"]);
        const foldback = stored[1];
        expect(foldback.id).toBeTruthy();
        const blocks = foldback.content as LlmToolResultContent[];
        expect(blocks.map((b) => b.toolCallId)).toEqual(["tc-1", "tc-2"]);
        expect(blocks[0]).toMatchObject({ type: "tool_result", content: "ok-a" });
        expect(blocks[1].isError).toBe(true);
        // 气上消息与桶同构；results 已清空，最终回答 step 不会重复折回。
        expect(qi.messages).toEqual(stored);
        expect(qi.results).toEqual([]);

        // 模拟最终回答 step：mou 产出新 decision 且 results 为空——只追加 assistant，
        // 不产生第二条折回消息（这正是清空 results 的意义）。
        qi.decision = {
          message: assistantMessage("最终回答"),
          toolCalls: [],
          textDeltaCompleted: true,
        };
        fuSegment(qi);
        const grown = harness.sessions.getMessages(qi.turn.id);
        expect(grown.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
        const foldbacks = grown.filter(
          (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result"),
        );
        expect(foldbacks).toHaveLength(1);
      } finally {
        handle.release();
      }
    } finally {
      await harness.cleanup();
    }
  });
});
