/**
 * 双载体符合性 · in-process 载体侧（β2 M2b，spec §7）。
 *
 * 六个迁移场景经 InProcessCarrier（函数直调、零序列化）跑全量载体中立断言；
 * httpws.test.ts 跑同一份场景代码并与本侧轨迹做归一化逐事件比对。
 * 本文件额外锁 in-process 独有的 eventsReplay 同功指令（WS 侧等价物是 ?since/_gap）。
 */
import { describe, expect, it } from "vitest";
import { makeTmpWorkspace } from "../../support/tmp-workspace.js";
import { CONFORMANCE_SCENARIOS } from "./scenarios.js";
import {
  assertClockDiscipline,
  attachEnvironment,
  buildRuntime,
  queueLlmFactory,
  textAnswerScript,
} from "./harness.js";

describe("v2 双载体符合性 · InProcessCarrier 六场景", () => {
  for (const scenario of CONFORMANCE_SCENARIOS) {
    it(`${scenario.name}：载体中立断言全部成立`, async () => {
      const builtScenario = await scenario.build();
      try {
        const env = await attachEnvironment("inprocess", builtScenario.built);
        try {
          await scenario.run(env, builtScenario);
          // 墙钟白名单的存在性/单调性在每条载体轨迹上独立成立。
          assertClockDiscipline(env.trace.events);
        } finally {
          await env.disposeTransport();
        }
      } finally {
        await builtScenario.built.dispose();
      }
    });
  }
});

describe("v2 双载体符合性 · eventsReplay 载体中立回放", () => {
  it("afterSeq=0 把环内帧在投影总线上重放一遍：重放帧与原留痕同序同载荷", async () => {
    const tmp = makeTmpWorkspace("warpcode-conf-replay-");
    const { factory } = queueLlmFactory([
      textAnswerScript("msg-replay-1", "回放测试。", ["回放测试。"]),
    ]);
    const built = await buildRuntime(tmp, { llmFactory: factory });
    try {
      const env = await attachEnvironment("inprocess", built);
      const { carrier, trace, client } = env;
      try {
        await carrier.send({ kind: "sendUserMessage", text: "跑一轮" });
        await trace.waitFor(
          (events) => events.some((e) => e.event === "turnComplete"),
          "turnComplete 到达",
        );
        // 结构化拷贝一份基准：重放投递的是同形载荷，之后要做深比较。
        const baseline = trace.events.map((e) => structuredClone(e));
        const lengthBefore = trace.events.length;

        await client.eventsReplay(0);
        await trace.waitFor((events) => events.length > lengthBefore, "重放帧到达");

        // 环里可能还有装载期历史帧（trace 起跑线之前的），从首个 turn 帧截齐。
        // dogfood 后 turn 的第一帧是 userMessageStarted 而非 turnStarted，锚点随之迁移；
        // baseline 也从同一帧截，保证两边都不含可能的装载期前缀。
        const tail = trace.events.slice(lengthBefore);
        const firstTurn = tail.findIndex((e) => e.event === "userMessageStarted");
        const baselineStart = baseline.findIndex((e) => e.event === "userMessageStarted");
        expect(tail.slice(firstTurn)).toEqual(baseline.slice(baselineStart));
      } finally {
        await env.disposeTransport();
      }
    } finally {
      await built.dispose();
    }
  });

  it("起点已滚出环：eventsReplay 回 replayGap 信封，调用方改走快照重建", async () => {
    const tmp = makeTmpWorkspace("warpcode-conf-gap-");
    const { factory } = queueLlmFactory([
      textAnswerScript("msg-gap-1", "小环测试。", ["小环测试。"]),
    ]);
    // 容量 4 的小环：一个 turn 十余帧必然淘汰早期帧。
    const built = await buildRuntime(tmp, {
      llmFactory: factory,
      observabilityConfig: { ringSize: 4 },
    });
    try {
      const env = await attachEnvironment("inprocess", built);
      const { carrier, trace, client } = env;
      try {
        await carrier.send({ kind: "sendUserMessage", text: "撑爆小环" });
        await trace.waitFor(
          (events) => events.some((e) => e.event === "turnComplete"),
          "turnComplete 到达",
        );

        const gap = await client.eventsReplay(1);
        // WS 侧等价物是 _gap 控制帧；in-process 走 debugResult 的 replayGap 信封。
        expect(gap).toMatchObject({ replayGap: true });
        expect(typeof (gap as { oldestSeq: number }).oldestSeq).toBe("number");

        // 快照重建路径：三类快照查询全部可用（与客户端 _gap 后的三连查询同功）。
        for (const query of ["assembly", "turnState", "timeline"] as const) {
          const data = (await env.client.debugQuery(query)) as { available: boolean };
          expect(data.available).toBe(true);
        }
      } finally {
        await env.disposeTransport();
      }
    } finally {
      await built.dispose();
    }
  });

  it("无观测人体：eventsReplay 静默 no-op，debugQuery 回 available:false 空信封", async () => {
    const tmp = makeTmpWorkspace("warpcode-conf-noobs-");
    const { factory } = queueLlmFactory([
      textAnswerScript("msg-noobs-1", "无观测件。", ["无观测件。"]),
    ]);
    // 三插件清单：无 observability，环与 debug 脏腑整体缺席。
    const assemblyPath = [
      "builtin:core-zang",
      "builtin:base",
      "builtin:turn-runner",
    ];
    const built = await buildRuntime(tmp, {
      llmFactory: factory,
      assemblyPath: tmp.write(
        ".warpcode/assembly.jsonc",
        JSON.stringify({ plugins: assemblyPath.map((ref) => ({ ref })) }),
      ),
    });
    try {
      const env = await attachEnvironment("inprocess", built);
      const { carrier, trace } = env;
      try {
        await carrier.send({ kind: "sendUserMessage", text: "纯对话" });
        await trace.waitFor(
          (events) => events.some((e) => e.event === "turnComplete"),
          "turnComplete 到达",
        );
        const lengthBefore = trace.events.length;
        // 无环：指令不抛错、不产生任何回程帧。
        await expect(carrier.send({
          kind: "eventsReplay",
          requestId: "conf-r-manual",
          afterSeq: 0,
        })).resolves.toBeUndefined();
        await Promise.resolve();
        expect(trace.events.length).toBe(lengthBefore);

        const data = (await env.client.debugQuery("turnState")) as { available: boolean };
        expect(data).toEqual({ available: false });
      } finally {
        await env.disposeTransport();
      }
    } finally {
      await built.dispose();
    }
  });
});
