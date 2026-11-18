/**
 * β4 合成插件：validateBindings 跨引用判例矩阵（纯函数，无 FS）。
 * 覆盖 stage 规格附录 B 的判例表，模块命名空间用手工 Map 构造。
 */
import { describe, expect, it } from "vitest";
import {
  legalAcupoints,
  validateBindings,
  type ModuleNamespace,
  type SynthContext,
} from "../../../src/v2/plugins/loader/binding-synth.js";
import { CENTRAL_SLOTS } from "../../../src/v2/plugins/base/index.js";
import { TOOL_SLOTS } from "../../../src/v2/plugins/tool-meridian/index.js";
import type { AssemblyManifest } from "../../../src/v2/plugins/loader/manifest.js";

const needleNs: ModuleNamespace = {
  trimNeedle: {
    __warpcodePrimitive: "needle",
    title: "裁剪针",
    kind: "wrap",
    handler: async () => {},
  },
};
const segmentNs: ModuleNamespace = {
  gateSegment: { __warpcodePrimitive: "segment", title: "闸门段", handler: () => {} },
};
const serviceNs: ModuleNamespace = {
  scratchFactory: {
    __warpcodePrimitive: "service",
    title: "草稿脏腑",
    key: "scratch",
    factory: () => ({}),
  },
};

function manifest(bindings: AssemblyManifest["bindings"], meridians: AssemblyManifest["meridians"] = []): AssemblyManifest {
  return {
    plugins: [{ ref: "file:demo" }],
    meridians,
    bindings,
  };
}

function ctx(namespaces: Map<string, ModuleNamespace>, listed = new Set(["demo"]), meridians: AssemblyManifest["meridians"] = []): SynthContext {
  return {
    kernel: {} as SynthContext["kernel"],
    namespaces,
    listedEnabled: listed,
    meridians,
  };
}

describe("β4 binding-synth validateBindings 判例矩阵", () => {
  it("legalAcupoints 与 base/tool-meridian 真实槽位常量同源（交叉锁）", () => {
    // 复制表漂移时这里先红，避免合成校验与内核穴道规则分叉。
    expect(legalAcupoints(CENTRAL_SLOTS)).toContain("before:mou");
    expect(legalAcupoints(CENTRAL_SLOTS)).toHaveLength(2 + CENTRAL_SLOTS.length * 2);
    expect(legalAcupoints(TOOL_SLOTS)).toContain("after:guardedExecute");
  });

  it("合法 needle/segment/service 三类 binding 全部通过", () => {
    const m = manifest(
      [
        { type: "needle", plugin: "demo", export: "trimNeedle", meridian: "central", point: "before:mou", kind: "wrap" },
        { type: "segment", plugin: "demo", export: "gateSegment", meridian: "review", slot: "gate" },
        { type: "service", plugin: "demo", export: "scratchFactory", key: "scratch" },
      ],
      [{ name: "review", slots: ["gate"] }],
    );
    const namespaces = new Map([["demo", { ...needleNs, ...segmentNs, ...serviceNs }]]);
    const issues = validateBindings(m, ctx(namespaces, new Set(["demo"]), m.meridians));
    expect(issues).toEqual([]);
  });

  it("plugin 不在启用清单 → plugin_not_listed", () => {
    const m = manifest([
      { type: "needle", plugin: "ghost", export: "x", meridian: "central", point: "before:mou", kind: "observe" },
    ]);
    const issues = validateBindings(m, ctx(new Map(), new Set(["demo"])));
    expect(issues[0].code).toBe("plugin_not_listed");
  });

  it("在册但未挂载（无命名空间）→ plugin_not_mounted", () => {
    const m = manifest([
      { type: "needle", plugin: "demo", export: "trimNeedle", meridian: "central", point: "before:mou", kind: "wrap" },
    ]);
    const issues = validateBindings(m, ctx(new Map()));
    expect(issues[0].code).toBe("plugin_not_mounted");
  });

  it("命名导出不存在 → export_missing", () => {
    const m = manifest([
      { type: "needle", plugin: "demo", export: "nope", meridian: "central", point: "before:mou", kind: "wrap" },
    ]);
    const issues = validateBindings(m, ctx(new Map([["demo", needleNs]])));
    expect(issues[0].code).toBe("export_missing");
  });

  it("原语 kind 与 binding type 不符 → primitive_kind_mismatch", () => {
    const m = manifest([
      // 导出是 needle，却声明成 segment 接线。
      { type: "segment", plugin: "demo", export: "trimNeedle", meridian: "review", slot: "gate" },
    ]);
    const issues = validateBindings(m, ctx(new Map([["demo", needleNs]])));
    expect(issues[0].code).toBe("primitive_kind_mismatch");
  });

  it("针的自声明 kind 与清单记录不一致 → primitive_kind_mismatch", () => {
    const m = manifest([
      // 原语自声明 wrap，清单写 observe。
      { type: "needle", plugin: "demo", export: "trimNeedle", meridian: "central", point: "before:mou", kind: "observe" },
    ]);
    const issues = validateBindings(m, ctx(new Map([["demo", needleNs]])));
    expect(issues[0].code).toBe("primitive_kind_mismatch");
  });

  it("穴道非法 → acupoint_illegal，文案与内核 AcupointNotFoundError 同源", () => {
    const m = manifest([
      { type: "needle", plugin: "demo", export: "trimNeedle", meridian: "central", point: "before:nope", kind: "wrap" },
    ]);
    const issues = validateBindings(m, ctx(new Map([["demo", needleNs]])));
    expect(issues[0].code).toBe("acupoint_illegal");
    expect(issues[0].message).toContain("合法穴道");
  });

  it("经络未定义 → meridian_unknown；槽位非法 → slot_illegal", () => {
    const segManifest = manifest(
      [{ type: "segment", plugin: "demo", export: "gateSegment", meridian: "review", slot: "nope" }],
      [{ name: "review", slots: ["gate"] }],
    );
    const segIssues = validateBindings(
      segManifest,
      ctx(new Map([["demo", segmentNs]]), new Set(["demo"]), segManifest.meridians),
    );
    expect(segIssues[0].code).toBe("slot_illegal");

    const unknownMeridian = manifest([
      { type: "segment", plugin: "demo", export: "gateSegment", meridian: "missing", slot: "gate" },
    ]);
    const issues = validateBindings(
      unknownMeridian,
      ctx(new Map([["demo", segmentNs]]), new Set(["demo"]), []),
    );
    expect(issues[0].code).toBe("meridian_unknown");
  });

  it("同槽位两条 segment / 同 key 两条 service → 重复拒绝", () => {
    const dupSegment = manifest(
      [
        { type: "segment", plugin: "demo", export: "gateSegment", meridian: "review", slot: "gate" },
        { type: "segment", plugin: "demo", export: "gateSegment", meridian: "review", slot: "gate" },
      ],
      [{ name: "review", slots: ["gate"] }],
    );
    const segIssues = validateBindings(
      dupSegment,
      ctx(new Map([["demo", segmentNs]]), new Set(["demo"]), dupSegment.meridians),
    );
    expect(segIssues.some((i) => i.code === "duplicate_segment")).toBe(true);

    const dupService = manifest([
      { type: "service", plugin: "demo", export: "scratchFactory", key: "scratch" },
      { type: "service", plugin: "demo", export: "scratchFactory", key: "scratch" },
    ]);
    const svcIssues = validateBindings(
      dupService,
      ctx(new Map([["demo", serviceNs]]), new Set(["demo"]), []),
    );
    expect(svcIssues.some((i) => i.code === "duplicate_service")).toBe(true);
  });

  it("同穴道多根 needle 合法（洋葱栈），不报重复", () => {
    const m = manifest([
      { type: "needle", plugin: "demo", export: "trimNeedle", meridian: "central", point: "before:mou", kind: "wrap" },
      { type: "needle", plugin: "demo", export: "trimNeedle", meridian: "central", point: "before:mou", kind: "wrap" },
    ]);
    const issues = validateBindings(m, ctx(new Map([["demo", needleNs]])));
    expect(issues).toEqual([]);
  });
});
