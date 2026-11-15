/**
 * base 穴道开放面：14 个自动派生穴道可扎针、wrap 针改写模型输入（DIY 闭环机制级
 * 预演）、非法穴道 loud fail、short-circuit 针真实截断下游槽位。
 */
import { describe, expect, it } from "vitest";
import type { LlmMessage } from "../../../src/llm/provider.js";
import {
  AcupointNotFoundError,
  PluginMountError,
  type Plugin,
  type Qi,
} from "../../../src/v2/kernel/index.js";
import { CENTRAL_SLOTS } from "../../../src/v2/plugins/base/index.js";
import type { TurnQi } from "../../../src/v2/contract/qi.js";
import { makeBaseHarness } from "../support/base-harness.js";
import { createFakeLlm, textScript } from "../support/fake-llm.js";

/** 14 穴道 = 经络首尾 2 个 + 六槽 × before/after。 */
const ALL_POINTS = [
  "before:meridian",
  ...CENTRAL_SLOTS.flatMap((slot) => [`before:${slot}`, `after:${slot}`]),
  "after:meridian",
];

function assistantMessage(): LlmMessage {
  return { id: "msg-a", role: "assistant", content: [{ type: "text", text: "ok" }] };
}

describe("v2 base 中脉 穴道即扩展面", () => {
  it("14 个穴道全部可扎 observe 针，内核逐点发 needle:added", async () => {
    const harness = await makeBaseHarness();
    try {
      const added: string[] = [];
      harness.kernel.events.subscribe("meridian:needle:added", (p) => added.push(p.point));

      const plugin: Plugin = harness.kernel.createPlugin("test-all-points", (ctx) => {
        for (const point of ALL_POINTS) {
          ctx.on("central", point, { kind: "observe" }, async (_qi, next) => {
            await next();
          });
        }
      });
      await harness.mountExtra(plugin);

      expect(ALL_POINTS).toHaveLength(14);
      expect(added).toEqual(ALL_POINTS);
    } finally {
      await harness.cleanup();
    }
  });

  it("before:mou wrap 针改写 messages 后，mou 段把新内容发给 llm（DIY 闭环）", async () => {
    const harness = await makeBaseHarness();
    try {
      const fake = createFakeLlm(textScript({ message: assistantMessage() }));
      await harness.mountLlm(fake.zang);

      // 用户插件视角的最小 DIY：在谋段前注入一条系统消息，模型立即可见。
      const plugin = harness.kernel.createPlugin("test-wrap-inject", (ctx) => {
        ctx.on("central", "before:mou", { kind: "wrap" }, async (rawQi, next) => {
          const qi = rawQi as TurnQi;
          qi.messages.push({
            id: "msg-needle",
            role: "system",
            content: [{ type: "text", text: "针注入的额外指令" }],
          });
          await next();
        });
      });
      await harness.mountExtra(plugin);

      const { qi, handle } = await harness.makeQi("用户原文");
      try {
        await harness.kernel.runMeridian("central", qi);
      } finally {
        handle.release();
      }

      // llm 脏腑收到的消息序列里，针注入的 system 块在 user 消息之后。
      const sent = fake.requests[0].messages;
      expect(sent.map((m) => m.role)).toEqual(["user", "system"]);
      expect(sent[1].content[0]).toMatchObject({ text: "针注入的额外指令" });
    } finally {
      await harness.cleanup();
    }
  });

  it("扎针引用不存在的穴道时抛 AcupointNotFoundError 并附合法清单", async () => {
    const harness = await makeBaseHarness();
    try {
      const plugin = harness.kernel.createPlugin("test-bad-point", (ctx) => {
        ctx.on("central", "before:nonsense", { kind: "observe" }, async (_q: Qi, next) => {
          await next();
        });
      });
      // mount 把 setup 期异常统一包成 PluginMountError，原始错误挂在 cause 上。
      await expect(harness.mountExtra(plugin)).rejects.toMatchObject({
        name: PluginMountError.name,
        cause: expect.any(AcupointNotFoundError),
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("before:fu short-circuit 针不调 next，fu/he 槽位被整体跳过", async () => {
    const harness = await makeBaseHarness();
    try {
      const fake = createFakeLlm(textScript({ message: assistantMessage() }));
      await harness.mountLlm(fake.zang);

      const plugin = harness.kernel.createPlugin("test-short-circuit", (ctx) => {
        ctx.on("central", "before:fu", { kind: "short-circuit" }, async () => {
          // 故意不调 next()：fu 与 he 都不应执行。
        });
      });
      await harness.mountExtra(plugin);

      const entered: string[] = [];
      harness.kernel.events.subscribe("meridian:segment:enter", (p) => entered.push(p.slot));

      const { qi, handle } = await harness.makeQi("短路测试");
      try {
        await harness.kernel.runMeridian("central", qi);
      } finally {
        handle.release();
      }

      // mou 已产出 decision，但 fu 被短路：assistant 消息不落 sessions。
      expect(entered).toEqual(["ru", "cai", "mou", "xing"]);
      expect(harness.sessions.getMessages(qi.turn.id).map((m) => m.role)).toEqual(["user"]);
    } finally {
      await harness.cleanup();
    }
  });
});
