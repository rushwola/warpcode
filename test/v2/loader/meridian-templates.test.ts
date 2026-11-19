/**
 * v2.1-L1 经络拓扑模板：纯数据形状与查表。
 */
import { describe, expect, it } from "vitest";
import {
  getMeridianTemplate,
  MERIDIAN_TEMPLATES,
  STANDARD_REACT_TEMPLATE,
  TOOL_LOOP_TEMPLATE,
} from "../../../src/v2/plugins/loader/meridian-templates.js";

describe("v2.1-L1 经络拓扑模板", () => {
  it("standard-react 主脉成圈且为六槽，与 base CENTRAL_SLOTS 对齐", () => {
    const meridian = STANDARD_REACT_TEMPLATE.meridians[0];
    expect(meridian.loop).toBe(true);
    expect(meridian.slots).toEqual(["ru", "cai", "mou", "xing", "fu", "he"]);
    expect(meridian.name).toBe("central");
  });

  it("tool-loop 是子经络（非循环），三槽", () => {
    const meridian = TOOL_LOOP_TEMPLATE.meridians[0];
    expect(meridian.loop).toBe(false);
    expect(meridian.slots).toEqual(["claim", "guardedExecute", "record"]);
  });

  it("查表：已知 id 返回模板，未知 id 返回 undefined（交由校验报错）", () => {
    expect(getMeridianTemplate("standard-react")).toBe(STANDARD_REACT_TEMPLATE);
    expect(getMeridianTemplate("nope")).toBeUndefined();
    expect(Object.keys(MERIDIAN_TEMPLATES)).toHaveLength(2);
  });
});
