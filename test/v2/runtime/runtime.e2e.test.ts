/**
 * createV2Runtime 端到端场景测试（stage §14.2 五 scenario + 关闭语义）。
 *
 * 与单测的分工：permission-gate/carrier 单测只验证组件本身；这里经唯一公开面
 * （carrier 指令进、投影事件出）驱动完整装配——loader 单轨 mount、core-zang 六脏腑、
 * base 中脉、turnRunner 状态机全部走生产代码，只有 llm 脏腑经同名属主替换接脚本假实现。
 */
import { describe, expect, it } from "vitest";
import { utimesSync } from "node:fs";
import type {
  LlmMessage,
  LlmUsage,
} from "../../../src/llm/provider.js";
import type { Kernel, ServiceFactory } from "../../../src/v2/kernel/index.js";
import type { ConfigZang } from "../../../src/v2/plugins/core-zang/config.js";
import type { LlmZang } from "../../../src/v2/plugins/core-zang/llm.js";
import type { SessionsZang } from "../../../src/v2/plugins/core-zang/sessions.js";
import {
  createV2Runtime,
  PROJECTION_EVENT_NAMES,
  type V2Runtime,
} from "../../../src/v2/runtime/index.js";
import { ScriptedPermission } from "../support/loader-harness.js";
import {
  collectProjection,
  makeFakeBuiltins,
  waitFor,
} from "../support/runtime-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import {
  createFakeLlm,
  GATE,
  textScript,
  type ScriptedStreamEvent,
} from "../support/fake-llm.js";

const USAGE: LlmUsage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };

// 事件名统一引用契约层冻结常量 PROJECTION_EVENT_NAMES（β2 起单一事实源），
// 不再手抄副本：目录增员时本文件零改动，漏订事件由契约快照测试兜底。

function assistantMessage(text: string): LlmMessage {
  return { id: "msg-a", role: "assistant", content: [{ type: "text", text }] };
}

interface RecordingLlm {
  /** 交给 makeFakeBuiltins 的 llm 工厂。 */
  factory: ServiceFactory<LlmZang>;
  /** 每次 streamChat 当时读到的 model 配置（验证配置热更到达脏腑）。 */
  seenModels: string[];
  /** 内层假实现：门闸与请求记录经它驱动/断言。 */
  fake: ReturnType<typeof createFakeLlm>;
}

/**
 * 记录型假 llm：脚本行为复用 createFakeLlm，外面包一层在每次请求时读取 config
 * 的当前 model——locator 绑定的 config record 是同一实例，set/热更后读到的就是新值。
 */
function makeRecordingLlm(script: ScriptedStreamEvent[]): RecordingLlm {
  const fake = createFakeLlm(script);
  const seenModels: string[] = [];
  const factory: ServiceFactory<LlmZang> = (c) => {
    const config = c.zang.config as ConfigZang;
    return {
      async *streamChat(messages, opts) {
        seenModels.push(String(config.get("llm", "model") ?? ""));
        yield* fake.zang.streamChat(messages, opts);
      },
      contextWindowSize: () => 128_000,
    };
  };
  return { factory, seenModels, fake };
}

/** 经内核快照读 sessions（与生产路由同序：preheat → snapshot → release）。 */
async function readSessionMessages(kernel: Kernel, turnId: string): Promise<LlmMessage[]> {
  await kernel.preheat("sessions");
  const snap = kernel.snapshot();
  try {
    return (snap.zang.sessions as SessionsZang).getMessages(turnId);
  } finally {
    snap.release();
  }
}

/** DIY 插件 fixture：before:mou wrap 针往消息序列注入一条 system 指令。 */
function diyPluginFiles(marker: string): Record<string, string> {
  return {
    "plugin.json": JSON.stringify({ name: "diy-marker", version: "0.0.1", entry: "index.ts" }),
    "index.ts": `import type { Plugin } from "warpcode/kernel-types";
const plugin: Plugin = {
  name: "diy-marker",
  setup(ctx) {
    ctx.on("central", "before:mou", { kind: "wrap" }, async (qi, next) => {
      qi.messages.push({
        id: "msg-diy",
        role: "system",
        content: [{ type: "text", text: ${JSON.stringify(marker)} }],
      });
      await next();
    });
  },
};
export default plugin;
`,
  };
}

interface StartedRuntime {
  runtime: V2Runtime;
  tmp: TmpWorkspace;
  events: Array<{ event: string; payload: unknown }>;
}

/** 标准启动：临时工作区 + 假 llm 人体，返回 runtime 与全量事件留痕。 */
async function startRuntime(
  tmp: TmpWorkspace,
  recording: RecordingLlm,
  options: {
    permissionRequester?: ScriptedPermission;
    assemblyPath?: string;
    configPollIntervalMs?: number;
  } = {},
): Promise<StartedRuntime> {
  const runtime = await createV2Runtime({
    root: tmp.dir,
    builtins: makeFakeBuiltins({
      root: tmp.dir,
      llmFactory: recording.factory,
      // 同一脚本替身同时承担 runtime 级与工具脉级询问，工具场景才能按队列编排应答并查 calls。
      ...(options.permissionRequester ? { permission: options.permissionRequester } : {}),
      ...(options.configPollIntervalMs !== undefined
        ? { configPollIntervalMs: options.configPollIntervalMs }
        : {}),
    }),
    ...(options.permissionRequester ? { permissionRequester: options.permissionRequester } : {}),
    ...(options.assemblyPath ? { assemblyPath: options.assemblyPath } : {}),
    ...(options.configPollIntervalMs !== undefined
      ? { configPollIntervalMs: options.configPollIntervalMs }
      : {}),
  });
  // 订阅在启动之后：装载期事件不在本断言面内（DIY 场景改由信任记录与针效果侧证）。
  const events = collectProjection(runtime.carrier, PROJECTION_EVENT_NAMES);
  return { runtime, tmp, events };
}

const namesOf = (events: Array<{ event: string }>): string[] => events.map((e) => e.event);

describe("v2 createV2Runtime 端到端场景", () => {
  it("场景①：纯文本 turn 的完整投影事件序列，sessions 落目录+用户+助手消息且 turnId 单调", async () => {
    const tmp = makeTmpWorkspace();
    const recording = makeRecordingLlm(
      textScript({ textChunks: ["你", "好"], message: assistantMessage("你好"), usage: USAGE }),
    );
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, recording);
      const { runtime, events } = started;

      await runtime.carrier.send({ kind: "sendUserMessage", text: "第一句" });
      await runtime.carrier.send({ kind: "sendUserMessage", text: "第二句" });

      // 两个 turn 各自一套完整生命周期，textDelta 两条对应两个分片。
      // β2 起每个 turn 外层包着观测帧：base 六槽各一对 segment 进出（textDelta/usage
      // 嵌在所属槽的进出之间），根中脉收口的 meridianRun/turnTimeline 先于 done/turnComplete。
      // dogfood 增补：userMessageStarted 是每 turn 第一帧，携带用户文本，先于 turnStarted。
      const textTurnNames = [
        "userMessageStarted",
        "turnStarted",
        "statusChanged",
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "textDelta", "textDelta",
        "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "usage",
        "segmentLeave",
        "meridianRun",
        "turnTimeline",
        "statusChanged",
        "turnComplete",
      ] as const;
      expect(namesOf(events)).toEqual([...textTurnNames, ...textTurnNames]);
      expect(events[0].payload).toEqual({ turnId: "turn-1", text: "第一句" });
      expect(events[1].payload).toEqual({ turnId: "turn-1" });
      expect(events[2].payload).toEqual({ state: "running" });
      // 单 turn 22 帧：userMessageStarted 领头，done/complete 与下一 turn 起点整体后移一位。
      expect(events[20].payload).toEqual({ state: "done" });
      expect(events[21].payload).toEqual({ turnId: "turn-1", reason: "normal" });
      expect(events[22].payload).toEqual({ turnId: "turn-2", text: "第二句" });
      expect(events[23].payload).toEqual({ turnId: "turn-2" });
      // 分片按流顺序原样投递。
      expect(events.filter((e) => e.event === "textDelta").map((e) => (e.payload as { text: string }).text))
        .toEqual(["你", "好", "你", "好"]);

      const first = await readSessionMessages(runtime.kernel, "turn-1");
      // α3 默认装配含工具脉：目录针在 before:cai 注入 system 目录消息，
      // 但 ru 槽在它之前，故消息序为 user → system(catalog) → assistant。
      // 目录注入不产生投影事件，上面的事件序列与 α2 纯对话完全一致。
      expect(first.map((m) => m.role)).toEqual(["user", "system", "assistant"]);
      expect((first[0].content[0] as { text: string }).text).toBe("第一句");
      expect(first[1].id).toBe("tool-catalog:turn-1");
      expect((first[1].content[0] as { text: string }).text).toContain("<available_tools>");
      // 每个 turn 各自的内容寻址 marker：turn-2 也会有自己的目录（id 带 turn-2）。
      const second = await readSessionMessages(runtime.kernel, "turn-2");
      expect(second.some((m) => m.id === "tool-catalog:turn-2")).toBe(true);
      expect(runtime.kernel.flightCount).toBe(0);

      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景②：DIY 闭环——file 插件信任询问后扎针生效，reload 换针后下一 turn 见新副作用", async () => {
    const tmp = makeTmpWorkspace();
    const recording = makeRecordingLlm(
      textScript({ textChunks: ["ok"], message: assistantMessage("ok") }),
    );
    let started: StartedRuntime | undefined;
    try {
      tmp.writePlugin("diy-marker", diyPluginFiles("DIY 指令 v1"));
      // base 必须先于 file 插件：针的经络 central 由 base 定义，装载序即清单序。
      tmp.write(
        ".warpcode/assembly.jsonc",
        JSON.stringify(
          {
            plugins: [
              { ref: "builtin:core-zang" },
              { ref: "builtin:base" },
              { ref: "builtin:turn-runner" },
              { ref: "file:diy-marker" },
            ],
          },
          null,
          2,
        ),
      );
      // 两次 allow-always：首次装载一次；改源码后 hash 漂移，reload 再问一次。
      const permission = new ScriptedPermission(["allow-always", "allow-always"]);

      started = await startRuntime(tmp, recording, {
        permissionRequester: permission,
        assemblyPath: tmp.path(".warpcode", "assembly.jsonc"),
      });
      const { runtime, events } = started;

      // 信任回路真实发生且 allow-always 落盘（0600 细节归 trust 单测，这里只认存在与 hash）。
      expect(permission.calls).toHaveLength(1);
      // α3 起 calls 是判别联合，先按 kind 收窄再读 plugin_trust 独有字段。
      expect(permission.calls[0].kind).toBe("plugin_trust");
      if (permission.calls[0].kind !== "plugin_trust") throw new Error("应为插件信任询问");
      expect(permission.calls[0].plugin).toBe("diy-marker");
      const stored = JSON.parse(tmp.read(".warpcode/plugins/trust.json")) as Record<
        string,
        { artifactHash: string }
      >;
      expect(stored["diy-marker"].artifactHash).toMatch(/^[0-9a-f]{64}$/);

      // 第一个 turn：针把 system 消息注入到 user 之后，模型侧立即可见。
      await runtime.carrier.send({ kind: "sendUserMessage", text: "用户原文" });
      const firstSent = recording.fake.requests[0].messages;
      expect(firstSent.map((m) => m.role)).toEqual(["user", "system"]);
      expect((firstSent[1].content[0] as { text: string }).text).toBe("DIY 指令 v1");

      // 改针（必须改 default-export 插件本体行为——字符串字面量进 bundle，hash 必变），
      // 并把 mtime 拨到未来，保证新构建产出新 outfile 文件名。
      tmp.writePlugin("diy-marker", diyPluginFiles("DIY 指令 v2"));
      const entry = tmp.path(".warpcode", "plugins", "diy-marker", "index.ts");
      utimesSync(entry, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));

      await runtime.carrier.send({ kind: "pluginsReload", name: "diy-marker" });

      // hash 漂移触发第二次询问；卸载/装载事件成对出现。
      expect(permission.calls).toHaveLength(2);
      expect(events).toContainEqual(
        expect.objectContaining({ event: "pluginUnloaded", payload: { name: "diy-marker", ref: "file:diy-marker" } }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ event: "pluginLoaded", payload: { name: "diy-marker", ref: "file:diy-marker" } }),
      );

      // 第二个 turn：新针生效，旧指令文本不再出现。
      await runtime.carrier.send({ kind: "sendUserMessage", text: "再问一句" });
      const secondSent = recording.fake.requests[1].messages;
      expect((secondSent[1].content[0] as { text: string }).text).toBe("DIY 指令 v2");
      expect(JSON.stringify(secondSent)).not.toContain("DIY 指令 v1");

      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景③：abortTurn 收敛为 turnAborted（无 turnError），flight 归零后可开新 turn", async () => {
    const tmp = makeTmpWorkspace();
    const recording = makeRecordingLlm([
      { type: "text_delta", text: "partial" },
      GATE,
    ]);
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, recording);
      const { runtime, events } = started;

      const turn = runtime.carrier.send({ kind: "sendUserMessage", text: "中断我" });
      // 等流真正起来再中断，保证 abort 打在流中途而非 preheat 期。
      await waitFor(() => recording.fake.requests.length === 1, { label: "fake llm 收到请求" });
      await runtime.carrier.send({ kind: "abortTurn" });
      await turn;

      expect(events).toContainEqual({ event: "turnAborted", payload: { turnId: "turn-1" } });
      expect(events.some((e) => e.event === "turnError")).toBe(false);
      expect(runtime.kernel.flightCount).toBe(0);

      // 互斥位已复位：新 turn 能启动（脚本耗尽无 message_done，mou 段以不完整流拒绝）。
      recording.fake.resolveGate();
      await expect(
        runtime.carrier.send({ kind: "sendUserMessage", text: "再试一次" }),
      ).rejects.toThrow(/message_done/);
      expect(events).toContainEqual({ event: "turnStarted", payload: { turnId: "turn-2" } });

      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景④：pluginsList 应答与 kernel.listMounted 严格一致并按 requestId 配对", async () => {
    const tmp = makeTmpWorkspace();
    const recording = makeRecordingLlm(
      textScript({ message: assistantMessage("ok") }),
    );
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, recording);
      const { runtime, events } = started;

      await runtime.carrier.send({ kind: "pluginsList", requestId: "req-42" });

      const answer = events.find((e) => e.event === "pluginList");
      expect(answer).toBeDefined();
      expect((answer!.payload as { requestId: string }).requestId).toBe("req-42");
      const answeredNames = (
        answer!.payload as { plugins: Array<{ name: string }> }
      ).plugins.map((p) => p.name);
      // 装载序：loader 宿主例外最先，随后清单七件套（mount 序即依赖序，驱动最后）。
      expect(answeredNames).toEqual([
        "plugin-loader",
        "core-zang",
        "base",
        "tool-meridian",
        "tool-read-file",
        "tool-bash",
        "observability",
        "turn-runner",
      ]);
      expect(answeredNames).toEqual(runtime.kernel.listMounted().map((m) => m.name));

      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景⑤：config 热更——指令写与外部改文件都投影 configChanged，llm 逐 turn 读到新 model", async () => {
    const tmp = makeTmpWorkspace();
    const recording = makeRecordingLlm(
      textScript({ message: assistantMessage("ok") }),
    );
    let started: StartedRuntime | undefined;
    try {
      tmp.write(
        ".warpcode/warpcode.jsonc",
        JSON.stringify({ llm: { model: "model-a", baseUrl: "http://local.test" } }, null, 2),
      );
      // 轮询调到 30ms：外部文件变更要在测试时限内被 mtime 轮询发现。
      started = await startRuntime(tmp, recording, { configPollIntervalMs: 30 });
      const { runtime, events } = started;

      await runtime.carrier.send({ kind: "sendUserMessage", text: "第一轮" });
      expect(recording.seenModels).toEqual(["model-a"]);

      // 指令写：config 脏腑自己投影 configChanged，无需等轮询。
      await runtime.carrier.send({
        kind: "configSet",
        namespace: "llm",
        key: "model",
        value: "model-b",
      });
      expect(events.some((e) => e.event === "configChanged")).toBe(true);
      await runtime.carrier.send({ kind: "sendUserMessage", text: "第二轮" });
      expect(recording.seenModels.at(-1)).toBe("model-b");

      // 外部改文件：绕过 config 脏腑直接覆写，靠 30ms mtime 轮询发现并投影。
      const changedBefore = events.filter((e) => e.event === "configChanged").length;
      tmp.write(
        ".warpcode/warpcode.jsonc",
        JSON.stringify({ llm: { model: "model-c", baseUrl: "http://local.test" } }, null, 2),
      );
      await waitFor(
        () => events.filter((e) => e.event === "configChanged").length > changedBefore,
        { label: "外部配置变更被轮询发现" },
      );

      // 查询类指令的 requestId 配对回路。
      await runtime.carrier.send({ kind: "configGet", requestId: "req-cfg", namespace: "llm" });
      const result = events.find((e) => e.event === "configResult");
      expect(result).toBeDefined();
      expect(result!.payload).toMatchObject({
        requestId: "req-cfg",
        values: { model: "model-c", baseUrl: "http://local.test" },
      });

      await runtime.carrier.send({ kind: "sendUserMessage", text: "第三轮" });
      expect(recording.seenModels.at(-1)).toBe("model-c");

      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("关闭语义：dispose 后 listMounted 为空，config 轮询定时器已清（不再产生事件）", async () => {
    const tmp = makeTmpWorkspace();
    const recording = makeRecordingLlm(
      textScript({ message: assistantMessage("ok") }),
    );
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, recording, { configPollIntervalMs: 30 });
      const { runtime, events } = started;
      expect(runtime.kernel.listMounted().length).toBeGreaterThan(0);

      await runtime.dispose();

      expect(runtime.kernel.listMounted()).toEqual([]);
      // 轮询间隔 30ms，等待覆盖至少三个轮询周期：定时器若存活，外部变更必有事件。
      const baseline = events.length;
      tmp.write(
        ".warpcode/warpcode.jsonc",
        JSON.stringify({ llm: { model: "after-dispose" } }, null, 2),
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(events.length).toBe(baseline);
    } finally {
      // 正常路径已 dispose；finally 兜底防断言失败时泄漏临时目录。
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });
});
