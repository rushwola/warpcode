/**
 * β4 画布纯函数测试（node 环境，零 React）：binding-diff 与客户端校验镜像。
 * 服务端权威校验在 binding-synth.test.ts，本文件只锁客户端即时反馈与差异计算。
 */
import { describe, expect, it } from "vitest";
import { computeBindingDiff, type CanvasDraft } from "../../../../src/entrypoints/web/client/src/views/canvas/binding-diff.js";
import {
  legalAcupoints,
  validateCanvasDraft,
  CODE_MERIDIAN_SLOTS,
} from "../../../../src/entrypoints/web/client/src/views/canvas/canvas-validation.js";

const emptyDraft: CanvasDraft = { plugins: [], meridians: [], bindings: [] };

describe("β4 computeBindingDiff 差异计算", () => {
  it("无改动：dirty=false，四组全空", () => {
    const draft: CanvasDraft = {
      plugins: [{ ref: "file:demo" }],
      meridians: [{ name: "review", slots: ["gate"] }],
      bindings: [
        { type: "service", plugin: "demo", export: "f", key: "scratch" },
      ],
    };
    const diff = computeBindingDiff(structuredClone(draft), structuredClone(draft));
    expect(diff.dirty).toBe(false);
    expect(diff.addedBindings).toEqual([]);
    expect(diff.removedBindings).toEqual([]);
  });

  it("新增一条针接线：计入 addedBindings 且 dirty", () => {
    const draft: CanvasDraft = {
      plugins: [],
      meridians: [],
      bindings: [
        {
          type: "needle",
          plugin: "demo",
          export: "n",
          meridian: "central",
          point: "before:mou",
          kind: "wrap",
        },
      ],
    };
    const diff = computeBindingDiff(emptyDraft, draft);
    expect(diff.dirty).toBe(true);
    expect(diff.addedBindings).toHaveLength(1);
    expect(diff.removedBindings).toEqual([]);
  });

  it("移除经络：计入 removedMeridians", () => {
    const saved: CanvasDraft = {
      plugins: [],
      meridians: [{ name: "review", slots: ["gate"] }],
      bindings: [],
    };
    const diff = computeBindingDiff(saved, emptyDraft);
    expect(diff.removedMeridians).toEqual([{ name: "review", slots: ["gate"] }]);
    expect(diff.dirty).toBe(true);
  });
});

describe("β4 validateCanvasDraft 客户端即时校验", () => {
  it("legalAcupoints 与服务端 CODE_MERIDIAN_SLOTS 规则一致（首尾 + 每槽 before/after）", () => {
    const points = legalAcupoints(CODE_MERIDIAN_SLOTS.central);
    expect(points).toContain("before:meridian");
    expect(points).toContain("after:meridian");
    expect(points).toContain("before:mou");
    expect(points).toHaveLength(2 + CODE_MERIDIAN_SLOTS.central.length * 2);
  });

  it("非法穴道 → acupoint_illegal；未知经络 → meridian_unknown", () => {
    const badPoint = validateCanvasDraft({
      meridians: [],
      bindings: [
        {
          type: "needle",
          plugin: "demo",
          export: "n",
          meridian: "central",
          point: "before:nope",
          kind: "observe",
        },
      ],
    });
    expect(badPoint[0].code).toBe("acupoint_illegal");

    const unknown = validateCanvasDraft({
      meridians: [],
      bindings: [
        { type: "segment", plugin: "demo", export: "s", meridian: "ghost", slot: "gate" },
      ],
    });
    expect(unknown[0].code).toBe("meridian_unknown");
  });

  it("同槽两条 segment、同 key 两条 service 分别报重复", () => {
    const seg = validateCanvasDraft({
      meridians: [{ name: "review", slots: ["gate"] }],
      bindings: [
        { type: "segment", plugin: "a", export: "s", meridian: "review", slot: "gate" },
        { type: "segment", plugin: "b", export: "s", meridian: "review", slot: "gate" },
      ],
    });
    expect(seg.some((i) => i.code === "duplicate_segment")).toBe(true);

    const svc = validateCanvasDraft({
      meridians: [],
      bindings: [
        { type: "service", plugin: "a", export: "f", key: "k" },
        { type: "service", plugin: "b", export: "f", key: "k" },
      ],
    });
    expect(svc.some((i) => i.code === "duplicate_service")).toBe(true);
  });

  it("同穴道多针合法（洋葱栈），不报重复", () => {
    const issues = validateCanvasDraft({
      meridians: [],
      bindings: [
        { type: "needle", plugin: "a", export: "n", meridian: "central", point: "before:mou", kind: "wrap" },
        { type: "needle", plugin: "b", export: "n", meridian: "central", point: "before:mou", kind: "observe" },
      ],
    });
    expect(issues).toEqual([]);
  });
});
