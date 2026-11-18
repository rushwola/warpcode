/**
 * β4 素材目录聚合单测：collectMaterials 只枚举已挂载且在册插件的命名原语。
 */
import { describe, expect, it } from "vitest";
import { collectMaterials } from "../../../src/v2/plugins/loader/assembly-materials.js";
import type { AssemblyManifest } from "../../../src/v2/plugins/loader/manifest.js";
import type { ModuleNamespace } from "../../../src/v2/plugins/loader/binding-synth.js";

function manifest(plugins: Array<{ ref: string; enabled?: boolean }>): AssemblyManifest {
  return {
    plugins: plugins.map((p) => ({ ref: p.ref, ...(p.enabled === false ? { enabled: false } : {}) })),
    meridians: [],
    bindings: [],
  };
}

const demoNs: ModuleNamespace = {
  default: { name: "demo", setup() {} },
  trimNeedle: {
    __warpcodePrimitive: "needle",
    title: "裁剪针",
    kind: "wrap",
    suggest: { meridian: "central", point: "before:mou" },
    handler: async () => {},
  },
  gateSegment: { __warpcodePrimitive: "segment", title: "闸门段", handler: () => {} },
  scratchFactory: {
    __warpcodePrimitive: "service",
    title: "草稿脏腑",
    key: "scratch",
    factory: () => ({}),
  },
  plainFunction: () => {}, // 裸函数不是原语，不进目录。
  badPrimitive: { __warpcodePrimitive: "needle" }, // 缺 title，不合格。
};

describe("β4 collectMaterials 素材聚合", () => {
  it("枚举三类命名原语，跳过 default/裸函数/缺 title 的坏描述符", () => {
    const namespaces = new Map([["demo", demoNs]]);
    const materials = collectMaterials(manifest([{ ref: "file:demo" }]), namespaces);
    expect(materials.map((m) => m.export).sort()).toEqual([
      "gateSegment",
      "scratchFactory",
      "trimNeedle",
    ]);
    const needle = materials.find((m) => m.export === "trimNeedle");
    expect(needle).toMatchObject({
      plugin: "demo",
      kind: "needle",
      needleKind: "wrap",
      suggest: { meridian: "central", point: "before:mou" },
    });
  });

  it("未挂载（无命名空间）与 disabled 的插件不入素材目录", () => {
    const withDisabled = collectMaterials(
      manifest([
        { ref: "file:demo" },
        { ref: "file:off", enabled: false },
      ]),
      new Map([
        ["demo", demoNs],
        ["off", demoNs],
      ]),
    );
    expect(new Set(withDisabled.map((m) => m.plugin))).toEqual(new Set(["demo"]));

    const notMounted = collectMaterials(
      manifest([{ ref: "file:ghost" }]),
      new Map(),
    );
    expect(notMounted).toEqual([]);
  });
});
