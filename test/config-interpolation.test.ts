import { afterEach, describe, expect, it } from "vitest";

import { interpolateEnvVars } from "../src/config/interpolation.js";

/**
 * Provider request.headers/body 插值的测试。
 *
 * v1.0 起统一为 `${env:VAR}`，旧的 `{env:VAR}` 仍需向后兼容。这里锁定两种语法
 * 都能解析，避免以后只改了 MCP 插值而漏了 provider 这条路径（两者用各自的正则，
 * 必须分别验证）。
 */
const SET_KEYS = ["INTERP_TEST_A", "INTERP_TEST_B", "INTERP_MISSING"];
afterEach(() => {
  for (const k of SET_KEYS) delete process.env[k];
});

describe("interpolateEnvVars", () => {
  it("识别推荐的 ${env:VAR} 与旧语法 {env:VAR}", () => {
    process.env.INTERP_TEST_A = "alpha";
    process.env.INTERP_TEST_B = "beta";
    const { value, warnings } = interpolateEnvVars(
      {
        a: "prefix-${env:INTERP_TEST_A}-suffix",
        b: "x{env:INTERP_TEST_B}y",
        plain: "no-placeholder",
      },
      "providers.test.request.headers",
    );
    expect(value).toEqual({
      a: "prefix-alpha-suffix",
      b: "xbetay",
      plain: "no-placeholder",
    });
    expect(warnings).toEqual([]);
  });

  it("递归处理嵌套对象/数组（request.body 场景）", () => {
    process.env.INTERP_TEST_A = "alpha";
    const { value } = interpolateEnvVars(
      { nested: { k: "${env:INTERP_TEST_A}" }, arr: ["{env:INTERP_TEST_A}", 1] },
      "providers.test.request.body",
    );
    expect(value).toEqual({ nested: { k: "alpha" }, arr: ["alpha", 1] });
  });

  it("缺失变量替换为空串并告警", () => {
    delete process.env.INTERP_MISSING;
    const { value, warnings } = interpolateEnvVars(
      { k: "${env:INTERP_MISSING}" },
      "providers.test.request.headers",
    );
    expect(value.k).toBe("");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].path).toBe("providers.test.request.headers.k");
    expect(warnings[0].message).toContain("INTERP_MISSING");
  });

  it("非字符串值（number/boolean/null）原样返回", () => {
    const { value, warnings } = interpolateEnvVars(
      { n: 42, b: true, z: null },
      "providers.test.request.body",
    );
    expect(value).toEqual({ n: 42, b: true, z: null });
    expect(warnings).toEqual([]);
  });
});
