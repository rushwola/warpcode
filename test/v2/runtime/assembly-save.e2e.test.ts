/**
 * β4 assemblySave 端到端：经真实 runtime carrier 发画布保存指令，
 * 验证权威校验拒绝坏清单、合法保存触发全量重装载与合成插件重建、广播 assemblySaved。
 */
import { describe, expect, it } from "vitest";
import { createV2Runtime } from "../../../src/v2/runtime/index.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import { makeFakeBuiltins, waitFor } from "../support/runtime-harness.js";
import type { LlmZang } from "../../../src/v2/plugins/core-zang/llm.js";
import type { ServiceFactory } from "../../../src/v2/kernel/index.js";
import type { ProjectionEvents } from "../../../src/v2/contract/events.js";
import type { Plugin } from "../../../src/v2/kernel/index.js";

const primPlugin = {
  "plugin.json": JSON.stringify({ name: "prim-demo", version: "0.0.1", entry: "index.ts" }),
  "index.ts": `
import type { Plugin } from "warpcode/kernel-types";
export const markNeedle = {
  __warpcodePrimitive: "needle" as const,
  title: "标记针",
  kind: "observe" as const,
  handler: async (qi: any, next: () => Promise<void>) => { qi.ran = true; await next(); },
};
const plugin: Plugin = { name: "prim-demo", setup() {} };
export default plugin;
`,
};

/** 用真实 builtin:base（定义 central 六槽），清单只登记 base + file 插件。 */
async function boot(tmp: TmpWorkspace) {
  tmp.writePlugin("prim-demo", primPlugin);
  tmp.write(
    ".warpcode/assembly.jsonc",
    JSON.stringify({
      plugins: [
        { ref: "builtin:base" },
        { ref: "file:prim-demo" },
      ],
    }),
  );
  const runtime = await createV2Runtime({
    root: tmp.dir,
    builtins: (kernel, projection) =>
      makeFakeBuiltins({
        root: tmp.dir,
        // 本测试只驱动自定义配置经络，不跑 LLM turn；最小桩满足工厂类型即可。
        llmFactory: (() => ({})) as unknown as ServiceFactory<LlmZang>,
      })(kernel, projection),
    permissionRequester: { request: async () => "allow-always" },
  });
  await runtime.assembleInitial();
  return runtime;
}

describe("β4 assemblySave 画布保存链路", () => {
  it("合法保存：写盘 + 全量重装载 + 合成插件生效 + assemblySaved 广播", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const runtime = await boot(tmp);
      const saved: Array<ProjectionEvents["assemblySaved"]> = [];
      runtime.carrier.on("assemblySaved", (p) => saved.push(p as never));

      expect(runtime.kernel.listMounted().some((m) => m.name === "$assembly-bindings")).toBe(false);

      await runtime.carrier.send({
        kind: "assemblySave",
        plugins: [
          { ref: "builtin:base" },
          { ref: "file:prim-demo" },
        ],
        meridians: [{ name: "review", slots: ["gate"] }],
        bindings: [
          {
            type: "needle",
            plugin: "prim-demo",
            export: "markNeedle",
            meridian: "review",
            point: "before:gate",
            kind: "observe",
          },
        ],
      });

      await waitFor(() => saved.length === 1);
      expect(saved[0]).toMatchObject({ pluginCount: 2, meridianCount: 1, bindingCount: 1 });
      expect(runtime.kernel.listMounted().some((m) => m.name === "$assembly-bindings")).toBe(true);
      expect(tmp.read(".warpcode/assembly.jsonc")).toContain("markNeedle");

      // 配置态经络只有合成针、无代码段，最小 qi 即可驱动，验证 binding 真实生效。
      const handle = runtime.kernel.snapshot();
      const qi = {
        messages: [],
        turn: { id: "t", state: "running", abort: new AbortController().signal },
        step: { index: 0 },
        zang: handle.zang,
      } as Record<string, unknown>;
      try {
        await runtime.kernel.runMeridian("review", qi as never);
        expect(qi.ran).toBe(true);
      } finally {
        handle.release();
      }
      await runtime.dispose();
    } finally {
      tmp.cleanup();
    }
  });

  it("坏 binding 整单拒绝：不写盘、不广播、保留旧装配", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const runtime = await boot(tmp);
      const before = tmp.read(".warpcode/assembly.jsonc");
      let saved = false;
      runtime.carrier.on("assemblySaved", () => {
        saved = true;
      });

      await expect(
        runtime.carrier.send({
          kind: "assemblySave",
          plugins: [{ ref: "file:prim-demo" }],
          meridians: [],
          bindings: [
            {
              type: "needle",
              plugin: "prim-demo",
              export: "ghost",
              meridian: "central",
              point: "before:mou",
              kind: "observe",
            },
          ],
        }),
      ).rejects.toThrow(/export_missing|ghost/);

      expect(saved).toBe(false);
      expect(tmp.read(".warpcode/assembly.jsonc")).toBe(before);
      await runtime.dispose();
    } finally {
      tmp.cleanup();
    }
  });
});
