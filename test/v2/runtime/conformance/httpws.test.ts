/**
 * 双载体符合性 · HTTP/WS 载体侧（β2 M2b，spec §7 架构验收正门）。
 *
 * 与 inprocess.test.ts 跑同一份载体中立场景代码，区别只在载体：
 * 真 loopback server（--port 0）+ 浏览器版 HttpWsCarrier 源码（Node 22 全局
 * fetch/WebSocket 跑同一份客户端传输，零 DOM/React）。
 *
 * 三层断言：
 * 1. 六场景各自的载体中立断言全部成立（与 in-process 侧同一份 run()）；
 * 2. 与 in-process 侧独立跑出的轨迹做归一化逐事件比对（墙钟白名单，其余逐字段相等）；
 * 3. 本文件专属的传输协议专项：?since 手动重连、_gap 快照重建、409 错误映射、
 *    围栏拒绝码、无观测人体 seq:0 降级、send 错误体名称保真。
 */
import { describe, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import type { ServiceFactory } from "../../../../src/v2/kernel/index.js";
import type { LlmZang } from "../../../../src/v2/plugins/core-zang/llm.js";
import { HttpWsCarrier } from "../../../../src/entrypoints/web/client/lib/carrier-http-ws.js";
import { createWebServer } from "../../../../src/entrypoints/web/server/index.js";
import { createFakeLlm, GATE, textScript } from "../../support/fake-llm.js";
import { makeTmpWorkspace } from "../../support/tmp-workspace.js";
import type { LlmMessage, LlmUsage } from "../../../../src/llm/provider.js";
import { CONFORMANCE_SCENARIOS } from "./scenarios.js";
import {
  assertClockDiscipline,
  attachEnvironment,
  buildRuntime,
  normalizeTrace,
  type BuiltRuntime,
  type RunningEnvironment,
  type TraceEvent,
} from "./harness.js";

/**
 * 在指定载体上完整跑一个场景，返回归一化前的原始轨迹（供跨载体比对）。
 * 两侧用各自独立的 build()——tmp 目录不同没关系，比对的是事件名与载荷语义，
 * 载荷里不含绝对路径（已在侦察阶段审计：turn 路径不发 logEntry，拒绝文案无路径）。
 */
async function runScenarioOn(
  kind: "inprocess" | "httpws",
  scenario: (typeof CONFORMANCE_SCENARIOS)[number],
): Promise<{ trace: TraceEvent[]; dispose: () => Promise<void> }> {
  const builtScenario = await scenario.build();
  const env = await attachEnvironment(kind, builtScenario.built);
  // 关键：必须真的跑一遍场景，trace 才会有留痕——早期版本漏了这行，
  // in-process 基准轨迹恒为空数组，toEqual 永远报"expected []"。
  await scenario.run(env, builtScenario);
  return {
    trace: env.trace.events,
    async dispose() {
      await env.disposeTransport();
      await builtScenario.built.dispose();
    },
  };
}

describe("v2 双载体符合性 · HttpWsCarrier 六场景与逐事件相等", () => {
  for (const scenario of CONFORMANCE_SCENARIOS) {
    it(`${scenario.name}：HTTP/WS 侧断言成立且与 in-process 轨迹归一化相等`, async () => {
      // 顺序跑两个独立人体：先 in-process 取基准轨迹，再 HTTP/WS 跑同一份场景。
      const inproc = await runScenarioOn("inprocess", scenario);
      let httpEnv: RunningEnvironment | undefined;
      let built: BuiltRuntime | undefined;
      try {
        const inprocTrace = inproc.trace.map((e) => structuredClone(e));

        const builtScenario = await scenario.build();
        built = builtScenario.built;
        httpEnv = await attachEnvironment("httpws", built);
        await scenario.run(httpEnv, builtScenario);
        assertClockDiscipline(httpEnv.trace.events);

        // 正门断言：归一化后逐事件、逐字段相等（墙钟字段只做存在性/单调性）。
        expect(normalizeTrace(httpEnv.trace.events)).toEqual(normalizeTrace(inprocTrace));
      } finally {
        await httpEnv?.disposeTransport();
        await built?.dispose();
        await inproc.dispose();
      }
    });
  }
});

describe("v2 双载体符合性 · HTTP/WS 传输协议专项", () => {
  const USAGE: LlmUsage = { inputTokens: 3, outputTokens: 5, totalTokens: 8 };

  /** 最小纯文本人体 + server + 浏览器版 carrier 的标准启动。 */
  async function startTextHarness(
    options: {
      llmFactory?: ServiceFactory<LlmZang>;
      observabilityConfig?: unknown;
      manifest?: unknown;
    } = {},
  ) {
    const tmp = makeTmpWorkspace("warpcode-conf-ws-");
    if (options.observabilityConfig !== undefined) {
      tmp.write(
        ".warpcode/warpcode.jsonc",
        JSON.stringify({ observability: options.observabilityConfig }),
      );
    }
    const assemblyPath = options.manifest
      ? tmp.write(".warpcode/assembly.jsonc", JSON.stringify(options.manifest, null, 2))
      : undefined;
    const llmFactory: ServiceFactory<LlmZang> =
      options.llmFactory ??
      (() => {
        const message: LlmMessage = {
          id: "msg-conf-text",
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
        };
        const fake = createFakeLlm(textScript({ textChunks: ["ok"], message, usage: USAGE }));
        return fake.zang;
      });
    const built = await buildRuntime(tmp, {
      llmFactory,
      ...(assemblyPath ? { assemblyPath } : {}),
    });
    const server = await createWebServer({
      runtime: built.runtime,
      port: 0,
      workspace: tmp.dir,
    });
    const carrier = new HttpWsCarrier(server.url);
    await carrier.whenConnected();
    let cleaned = false;
    return {
      tmp,
      built,
      server,
      carrier,
      baseUrl: server.url,
      async cleanup() {
        if (cleaned) return;
        cleaned = true;
        carrier.close();
        await server.close();
        await built.dispose();
      },
    };
  }

  it("手动断线重连：?since=lastSeq 只补增量，重连后实时帧序号严格接续", async () => {
    const h = await startTextHarness();
    try {
      const first = new HttpWsCarrier(h.baseUrl);
      // 等 _hello 而非 open：协议起跑线之后注册处理器，杜绝回放帧/首帧窗口歧义。
      await first.whenHello();
      const seen: Array<{ seq: number; event: string }> = [];
      // dogfood 后每 turn 第一帧是 userMessageStarted，两个 turn 起点事件都留痕，
      // 让 seq 接续断言锚定真实首帧而非假设 turnStarted 领头。
      first.on("userMessageStarted", () =>
        seen.push({ seq: first.seq, event: "userMessageStarted" }),
      );
      first.on("turnStarted", () => seen.push({ seq: first.seq, event: "turnStarted" }));
      // HTTP 202 在整轮 dispatch 完成后才返回——处理器必须在 send 之前挂好，
      // 否则 await send 兑现时 turnComplete 早已发射，one-shot 处理器会永久空等。
      const firstDone = new Promise<void>((resolve) => {
        const off = first.on("turnComplete", () => {
          off();
          resolve();
        });
      });
      await first.send({ kind: "sendUserMessage", text: "第一轮" });
      await firstDone;
      const maxSeq = first.seq;
      expect(maxSeq).toBeGreaterThan(0);
      first.close();

      // 新连接带 ?since=maxSeq：回放切片不得含 <= maxSeq 的旧帧。
      const second = new HttpWsCarrier(h.baseUrl, { initialSince: maxSeq });
      await second.whenHello();
      const liveSeqs: Array<{ seq: number; event: string }> = [];
      second.on("userMessageStarted", () =>
        liveSeqs.push({ seq: second.seq, event: "userMessageStarted" }),
      );
      second.on("turnStarted", () => liveSeqs.push({ seq: second.seq, event: "turnStarted" }));
      const secondDone = new Promise<void>((resolve) => {
        const off = second.on("turnComplete", () => {
          off();
          resolve();
        });
      });
      await second.send({ kind: "sendUserMessage", text: "第二轮" });
      await secondDone;
      // 第二轮所有帧都在水位之后；首帧恰为 maxSeq+1（回放与实时共享同一条环序列）。
      // dogfood 后首帧是 userMessageStarted，turnStarted 紧随其后占 maxSeq+2。
      expect(liveSeqs.length).toBeGreaterThan(0);
      expect(liveSeqs[0]).toEqual({ seq: maxSeq + 1, event: "userMessageStarted" });
      expect(liveSeqs[1]).toEqual({ seq: maxSeq + 2, event: "turnStarted" });
      expect(liveSeqs.every((frame) => frame.seq > maxSeq)).toBe(true);
      second.close();
    } finally {
      await h.cleanup();
    }
  });

  it("_gap 重建：小环淘汰起点后重连收到 _gap 控制帧，改走 debugQuery 快照三连", async () => {
    const h = await startTextHarness({ observabilityConfig: { ringSize: 4 } });
    try {
      const controls: Array<{ event: string; payload: unknown }> = [];
      const warm = new HttpWsCarrier(h.baseUrl, {
        onControl: (frame) => controls.push(frame),
      });
      await warm.whenHello();
      const warmDone = new Promise<void>((resolve) => {
        const off = warm.on("turnComplete", () => {
          off();
          resolve();
        });
      });
      await warm.send({ kind: "sendUserMessage", text: "撑爆小环" });
      await warmDone;
      warm.close();

      // since=1 而最老存活 seq 已大于 1：服务端广播 _gap。
      // 不用固定 setTimeout 盲等——onControl 回调里把 _gap 兑现成 Promise，
      // 控制帧到达即放行，慢机器不红、快机器不白等。
      const gapControls: Array<{ event: string; payload: unknown }> = [];
      let resolveGap!: (frame: { event: string; payload: unknown }) => void;
      const gapPromise = new Promise<{ event: string; payload: unknown }>((resolve) => {
        resolveGap = resolve;
      });
      const stale = new HttpWsCarrier(h.baseUrl, {
        initialSince: 1,
        onControl: (frame) => {
          gapControls.push(frame);
          if (frame.event === "_gap") resolveGap(frame);
        },
      });
      await stale.whenHello();
      expect(await gapPromise).toEqual({
        event: "_gap",
        payload: { missed: true },
      });

      // 客户端标准恢复动作：丢弃增量幻想，快照三连重建状态。
      // debugResult 处理器同样必须先于 send 注册（202 晚于 dispatch 的时序纪律）。
      for (const query of ["assembly", "turnState", "timeline"] as const) {
        const result = waitDebugResult(stale, `gap-${query}`);
        await stale.send({ kind: "debugQuery", requestId: `gap-${query}`, query });
        const data = (await result) as { available: boolean };
        expect(data.available).toBe(true);
      }
      stale.close();
      void controls;
    } finally {
      await h.cleanup();
    }
  });

  it("409 映射：在飞 turn 期间第二条指令拿到 RuntimeBusyError 同名 rejection", async () => {
    const message: LlmMessage = {
      id: "msg-gate-conf",
      role: "assistant",
      content: [{ type: "text", text: "完成" }],
    };
    const fake = createFakeLlm([
      { type: "text_delta", text: "生成中" },
      GATE,
      ...textScript({ textChunks: ["完成"], message, usage: USAGE }),
    ]);
    const h = await startTextHarness({ llmFactory: () => fake.zang });
    try {
      const firstTurn = h.carrier.send({ kind: "sendUserMessage", text: "在飞 turn" });
      await new Promise<void>((resolve) => {
        const off = h.carrier.on("textDelta", () => {
          off();
          resolve();
        });
      });

      // 互斥拒绝经真实 turn-runner 抛出、HTTP 层按 .name 映成 409、
      // carrier 按错误体重建成同名 Error——调用方只按 .name 编程，不感知载体。
      const rejection = await h.carrier
        .send({ kind: "sendUserMessage", text: "撞车 turn" })
        .then(
          () => new Error("应当拒绝"),
          (error: unknown) => error,
        );
      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).name).toBe("RuntimeBusyError");
      expect((rejection as Error).message).toMatch(/忙|busy/i);

      fake.resolveGate();
      await firstTurn;
    } finally {
      await h.cleanup();
    }
  });

  it("400 形状错误：未知 kind 与坏 JSON 的错误体都经 carrier 重建成 Error", async () => {
    const h = await startTextHarness();
    try {
      // 未知 kind：路由白名单拦截，不进 dispatcher。
      const badKind = await fetch(`${h.baseUrl}/api/commands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "nope" }),
      });
      expect(badKind.status).toBe(400);
      const body = (await badKind.json()) as { error: { name: string; message: string } };
      expect(body.error.message).toMatch(/kind/);

      // 经 carrier 发合法联合外的指令不可能（类型挡住），改验证坏 JSON 直连。
      const badJson = await fetch(`${h.baseUrl}/api/commands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{不是 json",
      });
      expect(badJson.status).toBe(400);
    } finally {
      await h.cleanup();
    }
  });

  it("围栏：恶意 Host 回 403；非法 Origin 的 WS 升级打不开", async () => {
    const h = await startTextHarness();
    try {
      // undici fetch 禁止覆盖 Host 头，围栏测试走 node:http 裸请求（与 M2a 同法）。
      const evilStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: h.server.port,
            path: "/health",
            method: "GET",
            headers: { Host: "evil.example.com" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(evilStatus).toBe(403);

      await expect(
        new Promise<void>((resolve, reject) => {
          const init = {
            headers: { Origin: `http://evil.example.com:${h.server.port}` },
          } as unknown as string | string[] | undefined;
          const ws = new WebSocket(
            `ws://127.0.0.1:${h.server.port}/api/events`,
            init,
          );
          const timer = setTimeout(() => reject(new Error("升级拒绝未落地")), 5000);
          ws.addEventListener("open", () => {
            clearTimeout(timer);
            reject(new Error("非法 Origin 竟升级成功"));
          });
          ws.addEventListener("error", () => {
            clearTimeout(timer);
            resolve();
          });
        }),
      ).resolves.toBeUndefined();
      expect(h.server.connectionCount()).toBe(1); // 只有 h.carrier 那条健康连接
    } finally {
      await h.cleanup();
    }
  });

  it("无观测人体：业务帧 seq 恒 0 照常投递，carrier.seq 始终为 0 不推进水位", async () => {
    const noObservability = {
      plugins: [
        { ref: "builtin:core-zang" },
        { ref: "builtin:base" },
        { ref: "builtin:tool-meridian" },
        { ref: "builtin:tool-read-file" },
        { ref: "builtin:tool-bash" },
        { ref: "builtin:turn-runner" },
      ],
    };
    const h = await startTextHarness({ manifest: noObservability });
    try {
      const hello: unknown[] = [];
      const carrier = new HttpWsCarrier(h.baseUrl, {
        onControl: (frame) => hello.push(frame),
      });
      // open 之后首帧才是 _hello：只等 whenConnected 时 hello 数组可能还是空的。
      await carrier.whenHello();
      expect((hello[0] as { payload: { ringSize: null } }).payload.ringSize).toBeNull();

      const done = new Promise<void>((resolve) => {
        const off = carrier.on("turnComplete", () => {
          off();
          resolve();
        });
      });
      await carrier.send({ kind: "sendUserMessage", text: "无环 turn" });
      await done;
      // seq:0"当下帧"不推进 lastSeq：客户端不得据此做增量续流幻想。
      expect(carrier.seq).toBe(0);
      carrier.close();
    } finally {
      await h.cleanup();
    }
  });
});

/** 等一个指定 requestId 的 debugResult 回程（专项测试内的轻量配对器）。 */
function waitDebugResult(carrier: HttpWsCarrier, requestId: string): Promise<unknown> {
  return new Promise((resolve) => {
    const off = carrier.on("debugResult", (payload) => {
      if (payload.requestId === requestId) {
        off();
        resolve(payload.data);
      }
    });
  });
}
