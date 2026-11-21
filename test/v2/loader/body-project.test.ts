/**
 * v2.1-L1 人体 → 装配清单投影：模板展开、loop 剥离、三段透传。
 */
import { describe, expect, it } from "vitest";
import { projectBodyToAssembly } from "../../../src/v2/plugins/loader/body-project.js";
import type { BodyManifest } from "../../../src/v2/plugins/loader/body-manifest.js";

function body(overrides: Partial<BodyManifest> = {}): BodyManifest {
  return {
    name: "demo",
    version: "1.0.0",
    primaryMeridian: "main",
    spiritSegment: "think",
    meridians: [{ name: "main", loop: true, slots: ["think"] }],
    plugins: [{ ref: "file:my-tools" }],
    bindings: [],
    ...overrides,
  };
}

describe("v2.1-L1 projectBodyToAssembly", () => {
  it("三段透传，loop 标记被剥离（合成插件只认 name+slots）", () => {
    const assembly = projectBodyToAssembly(body());
    expect(assembly.plugins).toEqual([{ ref: "file:my-tools" }]);
    expect(assembly.meridians).toEqual([{ name: "main", slots: ["think"] }]);
    expect(assembly.meridians[0]).not.toHaveProperty("loop");
  });

  it("模板经络排在自声明之前并入", () => {
    const assembly = projectBodyToAssembly(body({ templates: ["tool-loop"] }));
    expect(assembly.meridians.map((m) => m.name)).toEqual(["tool", "main"]);
    expect(assembly.meridians[0].slots).toEqual(["claim", "guardedExecute", "record"]);
  });

  it("投影出的槽位数组是拷贝，改投影不污染原人体", () => {
    const original = body();
    const assembly = projectBodyToAssembly(original);
    assembly.meridians[0].slots.push("hacked");
    expect(original.meridians[0].slots).toEqual(["think"]);
  });
});
