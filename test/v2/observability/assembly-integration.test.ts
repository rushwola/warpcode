/**
 * observability 装配集成测试（β2 M1b 出口）。
 *
 * 单测目录里的 logger/debug/bridge/timing 测试只验证组件本身；本文件经唯一公开面
 * createV2Runtime 驱动真实七件套装配，锁三件只有在装配层面才成立的事：
 *
 * 1. 观测人体可整体卸载——自定义清单不含 builtin:observability 时，做功回路（turn）
 *    完整闭环，观控指令回 available:false 空信封或静默 no-op，日志目录永不创建；
 * 2. observability config namespace 端到端生效——warpcode.jsonc 里的三键经 config
 *    脏腑流到观测工厂，坏值静默回退默认而不是让组合根启动失败；
 * 3. reload 自愈与 seq 回退——观测插件热替换后新 record 未构造的暗窗由 dispatch 的
 *    守卫式 preheat 补建，新环 seq 从 1 重来，拿着旧 seq 续流判 replayGap。
 *
 * 注意两个同名 logger 的分工（容易看错）：工厂上下文的 c.logger 是内核 consoleLogger，
 * 永远在场；本文件说的可卸载 logger 是 c.zang.logger（observability 注册的脏腑）。
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import type {
  LlmMessage,
  LlmUsage,
} from "../../../src/llm/provider.js";
import type { Kernel, ServiceFactory } from "../../../src/v2/kernel/index.js";
import type { LlmZang } from "../../../src/v2/plugins/core-zang/llm.js";
import type { DebugZang } from "../../../src/v2/plugins/observability/debug-zang.js";
import type { LoggerZang } from "../../../src/v2/plugins/observability/types.js";
import {
  createV2Runtime,
  PROJECTION_EVENT_NAMES,
  type V2Runtime,
} from "../../../src/v2/runtime/index.js";
import {
  collectProjection,
  makeFakeBuiltins,
} from "../support/runtime-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import { createFakeLlm, textScript } from "../support/fake-llm.js";

const USAGE: LlmUsage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

interface CollectedEvent {
  event: string;
  payload: unknown;
}

/** 最小纯文本假 llm 工厂：本文件不关心工具轨，只要 turn 能正常跑完。 */
function textLlmFactory(text = "ok"): ServiceFactory<LlmZang> {
  const message: LlmMessage = {
    id: "msg-text",
    role: "assistant",
    content: [{ type: "text", text }],
  };
  const fake = createFakeLlm(textScript({ textChunks: [text], message, usage: USAGE }));
  return () => fake.zang;
}

/**
 * 不含 observability 的六插件清单：DEFAULT_ASSEMBLY_REFS 原样摘掉观测件。
 * 清单是完全覆盖语义——thunk 目录里仍有第七件，只是清单不引用就不 mount。
 */
const NO_OBSERVABILITY_MANIFEST = {
  plugins: [
    { ref: "builtin:core-zang" },
    { ref: "builtin:base" },
    { ref: "builtin:tool-meridian" },
    { ref: "builtin:tool-read-file" },
    { ref: "builtin:tool-bash" },
    { ref: "builtin:turn-runner" },
  ],
};

/** file-sink 写盘走 Promise 回调链，一个宏任务足够让链上微任务全部落定。 */
const drainFileChain = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** 按 requestId 找 debugResult 回程（找不到给 undefined，由断言点判存在性）。 */
function findDebugResult(
  events: CollectedEvent[],
  requestId: string,
): { requestId: string; data: unknown } | undefined {
  const hit = events.find(
    (e) =>
      e.event === "debugResult" &&
      (e.payload as { requestId?: string }).requestId === requestId,
  );
  return hit?.payload as { requestId: string; data: unknown } | undefined;
}

/**
 * 经生产同序路径（preheat → snapshot → release）拿一个脏腑实例引用。
 * 只用于调用同步方法：release 不失效对象本身，只结束"本轮热替换可见性"的快照语义。
 */
async function resolveZang<T>(kernel: Kernel, key: string): Promise<T> {
  await kernel.preheat(key);
  const snap = kernel.snapshot();
  try {
    return (snap.zang as Record<string, unknown>)[key] as T;
  } finally {
    snap.release();
  }
}

/** 标准启动 + 全量投影留痕；可选预置 observability namespace 配置。 */
async function start(
  tmp: TmpWorkspace,
  options: { manifest?: unknown; observabilityConfig?: unknown } = {},
): Promise<{ runtime: V2Runtime; events: CollectedEvent[] }> {
  if (options.observabilityConfig !== undefined) {
    tmp.write(
      ".warpcode/warpcode.jsonc",
      JSON.stringify({ observability: options.observabilityConfig }),
    );
  }
  const assemblyPath = options.manifest
    ? tmp.write(".warpcode/assembly.jsonc", JSON.stringify(options.manifest, null, 2))
    : undefined;
  const runtime = await createV2Runtime({
    root: tmp.dir,
    ...(assemblyPath ? { assemblyPath } : {}),
    builtins: makeFakeBuiltins({ root: tmp.dir, llmFactory: textLlmFactory() }),
  });
  return { runtime, events: collectProjection(runtime.carrier, PROJECTION_EVENT_NAMES) };
}

describe("v2 observability 装配集成（M1b：可卸载/配置命名空间/reload 自愈）", () => {
  it("观测人体可整体卸载：清单缺件时 turn 照常闭环，debugQuery 回 available:false、eventsReplay 静默 no-op、无日志目录", async () => {
    const tmp = makeTmpWorkspace();
    let runtime: V2Runtime | undefined;
    try {
      const started = await start(tmp, { manifest: NO_OBSERVABILITY_MANIFEST });
      runtime = started.runtime;
      const { events } = started;

      // 两个观测脏腑根本没注册——serviceKeys 是 runtime dispatch 守卫的唯一判据。
      expect(runtime.kernel.serviceKeys()).not.toContain("logger");
      expect(runtime.kernel.serviceKeys()).not.toContain("debug");

      // 做功回路不依赖观测：完整 turn 正常跑完。
      await runtime.carrier.send({ kind: "sendUserMessage", text: "你好" });
      expect(events.some((e) => e.event === "turnComplete")).toBe(true);

      // debugQuery：缺席回空信封而不是抛错/映 500，web 观测视图据此显示空态。
      await runtime.carrier.send({
        kind: "debugQuery",
        requestId: "q-absent",
        query: "turnState",
      });
      expect(findDebugResult(events, "q-absent")?.data).toEqual({ available: false });

      // eventsReplay：无环时静默 no-op——本指令无配对 UI 等待，不发任何回程。
      await runtime.carrier.send({
        kind: "eventsReplay",
        requestId: "r-absent",
        afterSeq: 42,
      });
      expect(findDebugResult(events, "r-absent")).toBeUndefined();

      // file-sink 随插件一起缺席：跑过完整 turn 也不应诞生 logs 目录。
      expect(existsSync(tmp.path(".warpcode", "logs"))).toBe(false);

      await runtime.dispose();
    } finally {
      await runtime?.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("配置 fileLogging:false：投影 logEntry 照常投递，但任何日志写操作都不落盘", async () => {
    const tmp = makeTmpWorkspace();
    let runtime: V2Runtime | undefined;
    try {
      const started = await start(tmp, { observabilityConfig: { fileLogging: false } });
      runtime = started.runtime;
      const { events } = started;

      const logger = await resolveZang<LoggerZang>(runtime.kernel, "logger");
      logger.info("只进投影的一条");
      await drainFileChain();

      // projection-sink 永远在场：info 直通，logEntry 已上总线。
      expect(
        events.some(
          (e) =>
            e.event === "logEntry" &&
            (e.payload as { message?: string }).message === "只进投影的一条",
        ),
      ).toBe(true);
      // file-sink 未构造：目录惰性创建逻辑根本没有执行机会。
      expect(existsSync(tmp.path(".warpcode", "logs"))).toBe(false);

      await runtime.dispose();
    } finally {
      await runtime?.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("配置缺省时 fileLogging 默认为 true：logger 写入落到 .warpcode/logs/warpcode.log 的 JSONL", async () => {
    const tmp = makeTmpWorkspace();
    let runtime: V2Runtime | undefined;
    try {
      const started = await start(tmp);
      runtime = started.runtime;

      const logger = await resolveZang<LoggerZang>(runtime.kernel, "logger");
      logger.info("落盘的一条");
      await drainFileChain();

      const logFile = tmp.path(".warpcode", "logs", "warpcode.log");
      expect(existsSync(logFile)).toBe(true);
      // JSONL 最后一行即本次写入：级别/消息/时间戳同帧，形状可被 JSON.parse 直接消费。
      const lastLine = readFileSync(logFile, "utf8").trim().split("\n").at(-1);
      expect(lastLine).toBeDefined();
      const parsed = JSON.parse(lastLine as string) as {
        level: string;
        message: string;
        ts: number;
      };
      expect(parsed).toMatchObject({ level: "info", message: "落盘的一条" });
      expect(typeof parsed.ts).toBe("number");

      await runtime.dispose();
    } finally {
      await runtime?.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("配置坏值静默回退默认：拼错 level、负数 ringSize、非布尔 fileLogging 都不阻断启动与 turn", async () => {
    const tmp = makeTmpWorkspace();
    let runtime: V2Runtime | undefined;
    try {
      // 三个值全部非法：能启动本身就是 ringSize 回退的证据——-5 若漏网，
      // RingBuffer 构造会直接抛"环形缓冲容量必须为正数"。
      const started = await start(tmp, {
        observabilityConfig: { logLevel: "verbose", ringSize: -5, fileLogging: "yes" },
      });
      runtime = started.runtime;
      const { events } = started;

      const logger = await resolveZang<LoggerZang>(runtime.kernel, "logger");
      logger.debug("该被默认 info 门限丢弃");
      logger.info("该保留");
      await drainFileChain();

      // level 回退 info：debug 无影，info 照常投影。
      const messages = events
        .filter((e) => e.event === "logEntry")
        .map((e) => (e.payload as { message: string }).message);
      expect(messages).not.toContain("该被默认 info 门限丢弃");
      expect(messages).toContain("该保留");

      // 非布尔 fileLogging 回退默认 true：文件照常落盘。
      expect(existsSync(tmp.path(".warpcode", "logs", "warpcode.log"))).toBe(true);

      // debug 脏腑可用，四 query 之一正常应答（容量 512 的数值面由 ringSize 正向用例
      // 与 debug-zang 单测负责，这里只锁"坏值不炸人体"）。
      const debug = await resolveZang<DebugZang>(runtime.kernel, "debug");
      expect(debug.query("turnState")).toMatchObject({
        available: true,
        query: "turnState",
      });

      await runtime.dispose();
    } finally {
      await runtime?.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("配置 ringSize:3 生效：一个 turn 之后环里只留最后 3 帧且 seq 连续", async () => {
    const tmp = makeTmpWorkspace();
    let runtime: V2Runtime | undefined;
    try {
      const started = await start(tmp, { observabilityConfig: { ringSize: 3 } });
      runtime = started.runtime;

      // 一个纯文本 turn 产生 20+ 投影帧（六槽段对 + 业务帧 + 根收口），远超容量。
      await runtime.carrier.send({ kind: "sendUserMessage", text: "聊一句" });

      const debug = await resolveZang<DebugZang>(runtime.kernel, "debug");
      const replay = debug.replay(0);
      expect(replay.gap).toBe(false);
      if (replay.gap) throw new Error("afterSeq=0 永不判 gap（首连语义）");
      expect(replay.events).toHaveLength(3);
      // 留下的是全帧流最后三条，seq 连续单调。
      const seqs = replay.events.map((frame) => frame.seq);
      expect(seqs).toEqual([seqs[0], seqs[0] + 1, seqs[0] + 2]);
      expect(seqs[0]).toBeGreaterThan(3); // 前面的帧确实被淘汰过。

      await runtime.dispose();
    } finally {
      await runtime?.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("reload 观测插件：查询守卫 preheat 自愈暗窗，新环 seq 从 1 重来，旧 seq 续流判 replayGap", async () => {
    const tmp = makeTmpWorkspace();
    let runtime: V2Runtime | undefined;
    try {
      // 小容量让 turn 的早期帧必然被淘汰，gap 才能在一个 turn 内可达
      //（容量 512 时新环最老帧长期是 seq 1，正数 afterSeq 没有小于它的）。
      const started = await start(tmp, { observabilityConfig: { ringSize: 3 } });
      runtime = started.runtime;
      const { events } = started;

      // —— 第一个 turn：旧人体留帧，记下旧环的 seq 空间 ——
      await runtime.carrier.send({ kind: "sendUserMessage", text: "第一轮" });
      const debugBefore = await resolveZang<DebugZang>(runtime.kernel, "debug");
      const before = debugBefore.replay(0);
      expect(before.gap).toBe(false);
      if (before.gap) throw new Error("afterSeq=0 永不判 gap");
      expect(before.events).toHaveLength(3);
      const oldOldestSeq = before.events[0].seq;
      expect(oldOldestSeq).toBeGreaterThan(1);

      // —— 热替换：builtin reload 重跑 thunk，旧实例 EffectScope 撤订阅、新 record 已注册未构造 ——
      await runtime.carrier.send({
        kind: "pluginsReload",
        name: "observability",
      });
      expect(events).toContainEqual({
        event: "pluginUnloaded",
        payload: { name: "observability", ref: "builtin:observability" },
      });
      expect(events).toContainEqual({
        event: "pluginLoaded",
        payload: { name: "observability", ref: "builtin:observability" },
      });
      // record 仍在 serviceKeys：缺席的是"实例"而不是"注册"。
      expect(runtime.kernel.serviceKeys()).toContain("debug");

      // —— 自愈：首个 debugQuery 的守卫式 preheat 把新 record 构造起来 ——
      await runtime.carrier.send({
        kind: "debugQuery",
        requestId: "q-heal",
        query: "turnState",
      });
      const healed = findDebugResult(events, "q-heal");
      expect(healed?.data).toMatchObject({
        available: true,
        query: "turnState",
        // 新人体的 turn 镜像从零起步：reload 前的 turn-1 不被新实例记得。
        turn: { state: "idle" },
      });

      // 新环证据：构造后同调用栈发射的 debugResult 是新环第一帧，seq 重新从 1 起。
      const debugAfter = await resolveZang<DebugZang>(runtime.kernel, "debug");
      const freshRing = debugAfter.replay(0);
      expect(freshRing.gap).toBe(false);
      if (freshRing.gap) throw new Error("afterSeq=0 永不判 gap");
      expect(freshRing.events).toHaveLength(1);
      expect(freshRing.events[0]).toMatchObject({ seq: 1, event: "debugResult" });

      // —— 第二个 turn：新环沿 seq 2 继续，容量 3 使早期帧再次被淘汰 ——
      await runtime.carrier.send({ kind: "sendUserMessage", text: "第二轮" });
      const afterTurn = debugAfter.replay(0);
      expect(afterTurn.gap).toBe(false);
      if (afterTurn.gap) throw new Error("afterSeq=0 永不判 gap");
      expect(afterTurn.events).toHaveLength(3);
      const newOldestSeq = afterTurn.events[0].seq;
      expect(newOldestSeq).toBeGreaterThan(1);

      // 客户端拿着 reload 前的旧 seq（1 在旧环里曾合法）来增量续流：新环最老帧
      // 都比它新，缺口无法补，回 replayGap 信封，客户端必须改走快照三连重建。
      await runtime.carrier.send({
        kind: "eventsReplay",
        requestId: "r-gap",
        afterSeq: 1,
      });
      const gap = findDebugResult(events, "r-gap");
      expect(gap?.data).toMatchObject({ replayGap: true });
      expect((gap?.data as { oldestSeq: number }).oldestSeq).toBe(newOldestSeq);

      await runtime.dispose();
    } finally {
      await runtime?.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("墙钟 tripwire：观测人体在场不给 turn 带来数量级开销（宽松阈值，非基准测试）", async () => {
    // 两个同构临时工作区：一个六插件无观测、一个默认七插件，假 llm 同脚本。
    const tmpPlain = makeTmpWorkspace();
    const tmpObserved = makeTmpWorkspace();
    let plain: V2Runtime | undefined;
    let observed: V2Runtime | undefined;
    try {
      plain = (await start(tmpPlain, { manifest: NO_OBSERVABILITY_MANIFEST })).runtime;
      observed = (await start(tmpObserved)).runtime;

      const TURNS = 12;
      // 热身 turn 抹平懒构造（preheat/首次快照/日志目录惰性创建）的一次性开销，
      // 否则测量的是启动成本而不是每 turn 的流外成本。
      await plain.carrier.send({ kind: "sendUserMessage", text: "热身" });
      await observed.carrier.send({ kind: "sendUserMessage", text: "热身" });

      const timeAll = async (runtime: V2Runtime): Promise<number> => {
        const startedAt = performance.now();
        for (let i = 0; i < TURNS; i += 1) {
          await runtime.carrier.send({ kind: "sendUserMessage", text: `第 ${i} 轮` });
        }
        return performance.now() - startedAt;
      };
      // 各测两轮、交叉顺序、取较小值：调度噪声只压低不抬高，避免偶发抖动打红。
      const plainA = await timeAll(plain);
      const observedA = await timeAll(observed);
      const observedB = await timeAll(observed);
      const plainB = await timeAll(plain);
      const plainMs = Math.min(plainA, plainB);
      const observedMs = Math.min(observedA, observedB);

      // 阈值刻意宽松到"只拦灾难"：12 turn 总差 <250ms（约 20ms/turn 的流外预算），
      // 相对差不超过 3 倍。真回归（典型：每帧同步刷盘/同步网络）会是几十上百倍，
      // 必然越线；正常内存环形写入的噪声比阈值低一个数量级。
      expect(observedMs - plainMs).toBeLessThan(250);
      expect(observedMs).toBeLessThan(plainMs * 3 + 50);

      await plain.dispose();
      await observed.dispose();
    } finally {
      await plain?.dispose().catch(() => {});
      await observed?.dispose().catch(() => {});
      tmpPlain.cleanup();
      tmpObserved.cleanup();
    }
  });
});
