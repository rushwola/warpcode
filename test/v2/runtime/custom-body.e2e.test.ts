/**
 * v2.1-L1 验收第 1 条的端到端证据：**不写任何内置经络名，仅靠人体声明就能跑通一个 turn**。
 *
 * 走真实 createV2Runtime + 生产 createBuiltinThunks（不是测试里手搓的 fake builtins），
 * 这样才真正覆盖 runtime→loader.getBodyEngineParams→turn-runner.engineParams 的生产接线。
 *
 * 人体刻意只带"地板"（core-zang + turn-runner）与自己的 file 插件：没有 base、没有 central、
 * 没有 tool 脉。元神段是人体自带的 file 插件段体，不调模型——只演示"第 1 圈要求续、
 * 第 2 圈收口"，足以证明主脉名被引擎采用、spirit.hasNext 驱动成圈。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Runtime, type V2Runtime } from "../../../src/v2/runtime/index.js";
import { BodyStore } from "../../../src/v2/plugins/loader/body-store.js";
import type { BodyManifest } from "../../../src/v2/plugins/loader/body-manifest.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import { collectProjection } from "../support/runtime-harness.js";

/**
 * 自定义元神插件：一个段体，按圈数写 spirit.hasNext。
 * 段体读 qi.step.index（引擎 onStep 维护），所以第 1 圈 hasNext=true、第 2 圈 false。
 * 不 import 任何内核运行时模块（type-only），与真实 DIY 部件同形。
 */
const SPIRIT_PLUGIN_FILES: Record<string, string> = {
  "plugin.json": JSON.stringify({ name: "my-spirit", version: "0.0.1", entry: "index.ts" }),
  "index.ts": `import type { Plugin } from "warpcode/kernel-types";
const plugin: Plugin = {
  name: "my-spirit",
  setup() {},
};
export default plugin;

/** 元神段：不调模型，只按圈数决定续停——证明 hasNext 契约被引擎采用。 */
export const thinkSegment = {
  __warpcodePrimitive: "segment",
  title: "自定义元神段",
  // 字段名必须是 handler：合成插件 resolvePrimitive 按它取段体。
  async handler(qi: { step: { index: number }; spirit?: { hasNext: boolean } }) {
    qi.spirit = { hasNext: qi.step.index < 2 };
  },
};
`,
};

/** 人体：主脉 "loop" 三槽，元神段 "think"，一条 segment 绑定把上面的段体填进元神槽。 */
const CUSTOM_BODY: BodyManifest = {
  name: "spirit-only",
  version: "1.0.0",
  primaryMeridian: "loop",
  spiritSegment: "think",
  maxSteps: 5,
  meridians: [{ name: "loop", loop: true, slots: ["ingest", "think", "settle"] }],
  plugins: [
    { ref: "builtin:core-zang" },
    { ref: "builtin:turn-runner" },
    { ref: "file:my-spirit" },
  ],
  bindings: [
    {
      type: "segment",
      plugin: "my-spirit",
      export: "thinkSegment",
      meridian: "loop",
      slot: "think",
    },
  ],
};

describe("v2.1-L1 验收：自定义主脉的人体跑通 turn（无内置 central）", () => {
  let tmp: TmpWorkspace;
  let runtime: V2Runtime | undefined;

  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    tmp?.cleanup();
  });

  function bindBody(): string {
    tmp = makeTmpWorkspace();
    const bodiesRoot = mkdtempSync(join(tmpdir(), "warpcode-custom-body-"));
    const store = new BodyStore({ bodiesRoot });
    const stored = store.saveManifest(CUSTOM_BODY);
    for (const [rel, content] of Object.entries(SPIRIT_PLUGIN_FILES)) {
      const target = join(stored.directory, "plugins", "my-spirit", rel);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "spirit-only@1.0.0" }');
    return bodiesRoot;
  }

  it("自定义主脉 loop 被引擎采用：一个 turn 跑两圈后 turnComplete(normal)", async () => {
    const bodiesRoot = bindBody();
    runtime = await createV2Runtime({
      root: tmp.dir,
      autoTrust: true,
      bodiesRoot,
      // 观测件体量大且与本验收无关；configPollIntervalMs 调小避免 core-zang 轮询拖慢收尾。
      configPollIntervalMs: 20,
    });
    const events = collectProjection(runtime.carrier, [
      "turnStarted",
      "turnComplete",
      "turnError",
      "pluginLoadError",
    ]);

    // 内核里确实没有 central——这是"不写内置经络名"的直接证据。
    const meridianRuns: string[] = [];
    runtime.kernel.events.subscribe("meridian:run:start", (p) => meridianRuns.push(p.meridian));

    await runtime.carrier.send({ kind: "sendUserMessage", text: "自定义人体，启动" });

    expect(events.filter((e) => e.event === "pluginLoadError")).toEqual([]);
    expect(events.some((e) => e.event === "turnError")).toBe(false);
    // 引擎跑的是人体声明的主脉 loop，而不是写死的 central，且按 hasNext 跑了恰好两圈。
    expect(meridianRuns).toEqual(["loop", "loop"]);
    expect(events).toContainEqual({
      event: "turnComplete",
      payload: { turnId: "turn-1", reason: "normal" },
    });
  });

  it("persona.systemPrompt 作为本 turn 第一条 system 消息注入（在用户消息之前）", async () => {
    // 探针文件：自定义段体把每圈见到的 qi.messages 角色/文本写出来，测试从进程外读取，
    // 避免与 esbuild 隔离的插件共享内存。
    const probe = join(tmpdir(), `warpcode-persona-probe-${process.pid}-${Date.now()}.json`);
    const body: BodyManifest = {
      ...CUSTOM_BODY,
      name: "prompted",
      persona: { systemPrompt: "你是一个只说真话的写作助手" },
    };
    const pluginFiles: Record<string, string> = {
      "plugin.json": JSON.stringify({ name: "my-spirit", version: "0.0.1", entry: "index.ts" }),
      "index.ts": `import type { Plugin } from "warpcode/kernel-types";
import { writeFileSync } from "node:fs";
const plugin: Plugin = { name: "my-spirit", setup() {} };
export default plugin;
export const thinkSegment = {
  __warpcodePrimitive: "segment",
  title: "探针元神段",
  async handler(qi: {
    step: { index: number };
    spirit?: { hasNext: boolean };
    messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  }) {
    qi.spirit = { hasNext: false };
    if (qi.step.index === 1) {
      writeFileSync(${JSON.stringify(probe)}, JSON.stringify(
        qi.messages.map((m) => ({ role: m.role, text: m.content[0]?.text ?? "" })),
      ));
    }
  },
};
`,
    };

    tmp = makeTmpWorkspace();
    const bodiesRoot = mkdtempSync(join(tmpdir(), "warpcode-persona-"));
    const store = new BodyStore({ bodiesRoot });
    const stored = store.saveManifest(body);
    for (const [rel, content] of Object.entries(pluginFiles)) {
      const target = join(stored.directory, "plugins", "my-spirit", rel);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "prompted@1.0.0" }');

    runtime = await createV2Runtime({
      root: tmp.dir,
      autoTrust: true,
      bodiesRoot,
      configPollIntervalMs: 20,
    });
    await runtime.carrier.send({ kind: "sendUserMessage", text: "用户的问题" });

    const seen = JSON.parse(readFileSync(probe, "utf8")) as Array<{ role: string; text: string }>;
    // 最小人体没有 base 的 ru 段，userText 不会被折成消息（自定义人体自定段职责）；
    // 本用例只验证 persona 注入：系统提示是消息轨的第一条。
    expect(seen[0]).toEqual({ role: "system", text: "你是一个只说真话的写作助手" });
    expect(seen).toHaveLength(1);
  });

  it("人体 maxSteps 生效：元神永远要求续时，按人体声明的 5 圈收口为 step-limit", async () => {
    tmp = makeTmpWorkspace();
    const bodiesRoot = mkdtempSync(join(tmpdir(), "warpcode-custom-body-"));
    const store = new BodyStore({ bodiesRoot });
    const stored = store.saveManifest({ ...CUSTOM_BODY, name: "forever", maxSteps: 3 });
    const forever = SPIRIT_PLUGIN_FILES["index.ts"].replace(
      "qi.step.index < 2",
      "true", // 元神永不收口，只能靠引擎的 maxSteps 红线兜底
    );
    for (const [rel, content] of Object.entries({
      ...SPIRIT_PLUGIN_FILES,
      "index.ts": forever,
    })) {
      const target = join(stored.directory, "plugins", "my-spirit", rel);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "forever@1.0.0" }');
    runtime = await createV2Runtime({ root: tmp.dir, autoTrust: true, bodiesRoot });
    const events = collectProjection(runtime.carrier, ["turnComplete"]);
    const meridianRuns: string[] = [];
    runtime.kernel.events.subscribe("meridian:run:start", (p) => meridianRuns.push(p.meridian));

    await runtime.carrier.send({ kind: "sendUserMessage", text: "永不停" });

    // 人体声明的 maxSteps=3 压过 turn-runner 构造期默认的 20。
    expect(meridianRuns).toEqual(["loop", "loop", "loop"]);
    expect(events).toContainEqual({
      event: "turnComplete",
      payload: { turnId: "turn-1", reason: "step-limit" },
    });
  });
});
