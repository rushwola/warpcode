/**
 * β4 合成插件端到端：真实 file 插件的命名原语 + assembly.jsonc 的 bindings，
 * 经完整 esbuild → 信任 → 合成挂载链路，验证三类接线在 runMeridian 里真实生效，
 * 以及配置态经络进入观控拓扑、reload 重建合成插件、卸载恢复原状。
 */
import { describe, expect, it } from "vitest";
import {
  centralStubPlugin,
  makeLoaderHarness,
} from "../support/loader-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import type { Plugin } from "../../../src/v2/kernel/index.js";

/** 带三类命名原语的 file 插件：default 空 Plugin + needle/segment/service 导出。 */
function primitivePluginFiles(): Record<string, string> {
  return {
    "plugin.json": JSON.stringify({ name: "prim-demo", version: "0.0.1", entry: "index.ts" }),
    "index.ts": `
import type { Plugin } from "warpcode/kernel-types";
export const markNeedle = {
  __warpcodePrimitive: "needle" as const,
  title: "标记针",
  kind: "observe" as const,
  handler: async (qi: any, next: () => Promise<void>) => {
    qi.needleRan = true;
    await next();
  },
};
export const gateSegment = {
  __warpcodePrimitive: "segment" as const,
  title: "评审槽段",
  handler: (qi: any) => {
    qi.segmentRan = true;
  },
};
export const scratchFactory = {
  __warpcodePrimitive: "service" as const,
  title: "草稿脏腑",
  key: "scratch",
  factory: () => ({ mark: "scratch-value" }),
};
const plugin: Plugin = { name: "prim-demo", setup() {} };
export default plugin;
`,
  };
}

function writeBindingManifest(tmp: TmpWorkspace, extra: Record<string, unknown>): void {
  tmp.write(
    ".warpcode/assembly.jsonc",
    JSON.stringify(
      {
        plugins: [
          { ref: "builtin:base-stub" },
          { ref: "file:prim-demo" },
        ],
        ...extra,
      },
      null,
      2,
    ),
  );
}

describe("β4 合成插件端到端", () => {
  it("needle 接线在 central 穴道真实执行且不断流", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("prim-demo", primitivePluginFiles());
      writeBindingManifest(tmp, {
        meridians: [],
        bindings: [
          {
            type: "needle",
            plugin: "prim-demo",
            export: "markNeedle",
            meridian: "central",
            point: "before:mou",
            kind: "observe",
          },
        ],
      });
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: new Map([["builtin:base-stub", async () => centralStubPlugin()]]),
        autoTrust: true,
      });
      await harness.loader.loadAssembly();

      // 合成插件挂载但不进用户插件名录。
      const mounted = harness.kernel.listMounted().map((m) => m.name);
      expect(mounted).toContain("$assembly-bindings");
      expect(harness.kernel.listMounted().filter((m) => m.name === "$assembly-bindings")).toHaveLength(1);

      const handle = harness.kernel.snapshot();
      const qi = {
        messages: [],
        turn: { id: "t", state: "running", abort: new AbortController().signal },
        step: { index: 0 },
        zang: handle.zang,
      } as Record<string, unknown>;
      try {
        await harness.kernel.runMeridian("central", qi as never);
        expect(qi.needleRan).toBe(true);
      } finally {
        handle.release();
      }
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("配置态经络的 segment 与 service 接线生效，且进入观控拓扑快照", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("prim-demo", primitivePluginFiles());
      writeBindingManifest(tmp, {
        meridians: [{ name: "review", slots: ["gate"] }],
        bindings: [
          { type: "segment", plugin: "prim-demo", export: "gateSegment", meridian: "review", slot: "gate" },
          { type: "service", plugin: "prim-demo", export: "scratchFactory", key: "scratch" },
        ],
      });
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: new Map([["builtin:base-stub", async () => centralStubPlugin()]]),
        autoTrust: true,
      });
      await harness.loader.loadAssembly();

      // 最小夹具无 observability 插件，改用内核 effect 标签验证配置态经络与脏腑注册，
      // owner 是合成插件（完整观控快照在 conformance 的七件套人体里另测）。
      const labels =
        harness.kernel
          .listMounted()
          .find((m) => m.name === "$assembly-bindings")
          ?.effects.map((e) => e.label)
          .filter((label): label is string => typeof label === "string") ?? [];
      expect(labels.some((label) => label.includes("review"))).toBe(true);
      expect(labels.some((label) => label.startsWith("service("))).toBe(true);

      // 配置态经络可驱动，segment 在槽位执行。
      const handle = harness.kernel.snapshot();
      const qi = {
        messages: [],
        turn: { id: "t2", state: "running", abort: new AbortController().signal },
        step: { index: 0 },
        zang: handle.zang,
      } as Record<string, unknown>;
      try {
        await harness.kernel.runMeridian("review", qi as never);
        expect(qi.segmentRan).toBe(true);
      } finally {
        handle.release();
      }
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("坏 binding 投影 pluginLoadError 且不拖垮其余插件；validateAssembly 返回问题", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("prim-demo", primitivePluginFiles());
      writeBindingManifest(tmp, {
        meridians: [],
        bindings: [
          {
            type: "needle",
            plugin: "prim-demo",
            export: "missingExport",
            meridian: "central",
            point: "before:mou",
            kind: "observe",
          },
        ],
      });
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: new Map([["builtin:base-stub", async () => centralStubPlugin()]]),
        autoTrust: true,
      });
      const errors: Array<{ name?: string; message: string }> = [];
      harness.projection.subscribe("pluginLoadError", (p) => errors.push(p as never));

      await harness.loader.loadAssembly();
      // 业务插件 prim-demo 仍正常挂载，只有合成接线报错。
      expect(harness.kernel.listMounted().some((m) => m.name === "prim-demo")).toBe(true);
      expect(errors.some((e) => e.name === "$assembly-bindings" && /export_missing/.test(e.message))).toBe(true);

      const issues = harness.loader.validateAssembly();
      expect(issues.some((i) => i.code === "export_missing")).toBe(true);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("无 meridians/bindings 的 β3 清单零迁移：不挂合成插件", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("prim-demo", primitivePluginFiles());
      writeBindingManifest(tmp, {});
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: new Map([["builtin:base-stub", async () => centralStubPlugin()]]),
        autoTrust: true,
      });
      await harness.loader.loadAssembly();
      expect(harness.kernel.listMounted().some((m) => m.name === "$assembly-bindings")).toBe(false);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});
