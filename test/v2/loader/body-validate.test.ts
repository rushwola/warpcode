/**
 * v2.1-L1 人体清单校验：两条拓扑不变量、引用闭合、基础形状。
 * 纯函数零 IO，错误用 {path,code,message} 与 binding-synth 同构。
 */
import { describe, expect, it } from "vitest";
import { validateBody, isValidBody } from "../../../src/v2/plugins/loader/body-validate.js";
import type { BodyManifest } from "../../../src/v2/plugins/loader/body-manifest.js";

/** 合法人体基线：各失败用例在它上面做单点破坏。 */
function validBody(): BodyManifest {
  return {
    name: "programmer",
    version: "1.0.0",
    primaryMeridian: "main",
    spiritSegment: "think",
    maxSteps: 20,
    meridians: [
      { name: "main", loop: true, slots: ["ingest", "think", "act", "settle"] },
      { name: "review", loop: false, slots: ["gate"] },
    ],
    plugins: [{ ref: "file:my-tools" }],
    bindings: [
      {
        type: "needle",
        plugin: "my-tools",
        export: "markNeedle",
        meridian: "main",
        point: "before:think",
        kind: "observe",
      },
      { type: "service", plugin: "my-tools", export: "storeFactory", key: "store" },
    ],
    persona: {
      llm: { providerId: "openai", model: "gpt-4o-mini" },
      temperature: 0.2,
    },
  };
}

/** 按 code 收集问题，断言更聚焦。 */
function codes(body: BodyManifest, templateIds: readonly string[] = []): string[] {
  return validateBody(body, templateIds).map((issue) => issue.code);
}

describe("v2.1-L1 validateBody 人体校验", () => {
  it("合法人体通过（含 service 接线无 meridian 字段的情形）", () => {
    const issues = validateBody(validBody());
    expect(issues).toEqual([]);
    expect(isValidBody(validBody())).toBe(true);
  });

  it("元数据：坏名字与空版本被拒", () => {
    const badName = validBody();
    badName.name = "../escape";
    expect(codes(badName)).toContain("bad_name");

    const badVersion = validBody();
    badVersion.version = "  ";
    expect(codes(badVersion)).toContain("bad_version");
  });

  it("不变量一：主循环脉必须在 meridians 中且 loop=true", () => {
    const missing = validBody();
    missing.primaryMeridian = "ghost";
    expect(codes(missing)).toContain("primary_not_found");

    const notLoop = validBody();
    notLoop.meridians[0] = { name: "main", slots: ["ingest", "think"] };
    expect(codes(notLoop)).toContain("primary_not_loop");
  });

  it("只允许一条 loop 脉：子经络声明 loop 被拒", () => {
    const twoLoops = validBody();
    twoLoops.meridians[1] = { name: "review", loop: true, slots: ["gate"] };
    expect(codes(twoLoops)).toContain("multiple_loops");
  });

  it("不变量二：元神段必须是主脉上的真实槽位", () => {
    const badSpirit = validBody();
    badSpirit.spiritSegment = "not-a-slot";
    expect(codes(badSpirit)).toContain("spirit_not_on_primary");
  });

  it("经络声明：重名、空槽位、非法槽位各自报错", () => {
    const duplicate = validBody();
    duplicate.meridians.push({ name: "main", loop: false, slots: ["x"] });
    expect(codes(duplicate)).toContain("duplicate_meridian");

    const emptySlots = validBody();
    emptySlots.meridians[1] = { name: "review", slots: [] };
    expect(codes(emptySlots)).toContain("empty_slots");

    const badSlot = validBody();
    badSlot.meridians[1] = { name: "review", slots: ["bad.slot"] };
    expect(codes(badSlot)).toContain("bad_slot");
  });

  it("闭合性：binding 引用未声明经络被拒，引用模板经络通过", () => {
    const unknownMeridian = validBody();
    unknownMeridian.bindings = [
      {
        type: "segment",
        plugin: "my-tools",
        export: "gateSegment",
        meridian: "no-such-meridian",
        slot: "gate",
      },
    ];
    expect(codes(unknownMeridian)).toContain("meridian_unknown");

    // 引用 standard-react 模板后，central 成为可用经络。
    const viaTemplate = validBody();
    viaTemplate.bindings = [
      {
        type: "needle",
        plugin: "my-tools",
        export: "trimNeedle",
        meridian: "central",
        point: "before:mou",
        kind: "wrap",
      },
    ];
    expect(codes(viaTemplate, ["standard-react"])).not.toContain("meridian_unknown");

    // 未知模板 id 自身报错。
    expect(codes(viaTemplate, ["does-not-exist"])).toContain("unknown_template");
  });

  it("templates 自描述：主脉与元神段可直接来自模板，不必在 body 里重抄槽位", () => {
    const body: BodyManifest = {
      name: "std",
      version: "1.0.0",
      templates: ["standard-react"],
      primaryMeridian: "central",
      spiritSegment: "mou",
      meridians: [],
      plugins: [],
      bindings: [
        {
          type: "needle",
          plugin: "my-tools",
          export: "trimNeedle",
          meridian: "central",
          point: "before:mou",
          kind: "wrap",
        },
      ],
    };
    expect(validateBody(body)).toEqual([]);

    // 模板里没有的槽位仍然被元神段校验拦住，证明走的是模板的真实槽位表。
    expect(codes({ ...body, spiritSegment: "think" })).toContain("spirit_not_on_primary");
  });

  it("自声明经络与引用模板同名判重（两个定义源会冲突）", () => {
    const body: BodyManifest = {
      name: "dup",
      version: "1.0.0",
      templates: ["standard-react"],
      primaryMeridian: "central",
      spiritSegment: "mou",
      meridians: [{ name: "central", loop: true, slots: ["x"] }],
      plugins: [],
      bindings: [],
    };
    expect(codes(body)).toContain("duplicate_meridian");
  });

  it("persona：llm 缺字段、temperature 越界被拒；无 persona 合法", () => {
    const badLlm = validBody();
    badLlm.persona = { llm: { providerId: "", model: "x" } };
    expect(codes(badLlm)).toContain("bad_persona_llm");

    const badTemp = validBody();
    badTemp.persona = { temperature: 3 };
    expect(codes(badTemp)).toContain("bad_temperature");

    const noPersona = validBody();
    delete noPersona.persona;
    expect(validateBody(noPersona)).toEqual([]);
  });

  it("一次校验返回全部问题而非短路", () => {
    const broken = validBody();
    // 三个破坏点落在相互独立的校验函数，避免主脉缺失导致后续判定提前 return。
    broken.name = "!!"; // validateMeta
    broken.meridians[1] = { name: "review", slots: [] }; // validateMeridians
    broken.persona = { temperature: 9 }; // validatePersona
    const issues = validateBody(broken);
    expect(issues.length).toBeGreaterThanOrEqual(3);
    // 每条都带 JSON path 与 code，供画布节点定位。
    for (const issue of issues) {
      expect(issue.path).toBeTruthy();
      expect(issue.code).toBeTruthy();
      expect(issue.message).toBeTruthy();
    }
  });
});
