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

  it("未登记插件与无命名空间（未挂载）不入素材；disabled 但已挂载仍计入", () => {
    // disabled 但有命名空间（β3 手动 mount 路径）：挂载即素材，enabled 不参与门槛。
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
    expect(new Set(withDisabled.map((m) => m.plugin))).toEqual(new Set(["demo", "off"]));

    // 有清单但没命名空间（未挂载）：不入素材。
    const notMounted = collectMaterials(
      manifest([{ ref: "file:ghost" }]),
      new Map(),
    );
    expect(notMounted).toEqual([]);

    // 有命名空间但不在清单（未登记草稿）：不入素材。
    const notListed = collectMaterials(
      manifest([{ ref: "file:demo" }]),
      new Map([
        ["demo", demoNs],
        ["stranger", demoNs],
      ]),
    );
    expect(new Set(notListed.map((m) => m.plugin))).toEqual(new Set(["demo"]));
  });
});
