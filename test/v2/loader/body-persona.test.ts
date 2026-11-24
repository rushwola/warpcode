/**
 * v2.1-L1 persona 解析与就绪检查：纯函数，凭证查询以回调注入。
 */
import { describe, expect, it } from "vitest";
import {
  checkBodyReadiness,
  requiredProviders,
  resolvePersona,
} from "../../../src/v2/plugins/loader/body-persona.js";
import type { BodyManifest } from "../../../src/v2/plugins/loader/body-manifest.js";

function body(overrides: Partial<BodyManifest> = {}): BodyManifest {
  return {
    name: "demo",
    version: "1.0.0",
    primaryMeridian: "main",
    spiritSegment: "think",
    meridians: [{ name: "main", loop: true, slots: ["think"] }],
    plugins: [],
    bindings: [],
    ...overrides,
  };
}

describe("v2.1-L1 resolvePersona", () => {
  it("未声明 persona 返回 undefined（只有结构的人体合法）", () => {
    expect(resolvePersona(body())).toBeUndefined();
  });

  it("声明则原样返回，调用方不复制第二份", () => {
    const persona = { systemPrompt: "你是写作助手", llm: { providerId: "openai", model: "gpt-x" } };
    expect(resolvePersona(body({ persona }))).toBe(persona);
  });
});

describe("v2.1-L1 requiredProviders", () => {
  it("requires 与 persona.llm 取并集、去重、保序", () => {
    const manifest = body({
      requires: { providers: ["openai", "deepseek", "openai"] },
      persona: { llm: { providerId: "deepseek", model: "m" }, temperature: 0.3 },
    });
    expect(requiredProviders(manifest)).toEqual(["openai", "deepseek"]);
  });

  it("空串/非字符串声明被忽略，不产生伪需求", () => {
    const manifest = body({
      requires: { providers: ["", "  ", "openai", 42 as unknown as string] },
    });
    expect(requiredProviders(manifest)).toEqual(["openai"]);
  });

  it("没有任何 provider 需求时返回空数组", () => {
    expect(requiredProviders(body())).toEqual([]);
  });
});

describe("v2.1-L1 checkBodyReadiness", () => {
  it("凭证齐全：missing 为空", () => {
    const manifest = body({ requires: { providers: ["openai", "deepseek"] } });
    const result = checkBodyReadiness(manifest, (id) => id === "openai" || id === "deepseek");
    expect(result).toEqual({ missingProviders: [], hasRequirements: true });
  });

  it("缺凭证只报缺的那个，供 web 引导（导入成功、运行阻断）", () => {
    const manifest = body({
      requires: { providers: ["openai", "deepseek"] },
      persona: { llm: { providerId: "ollama", model: "local" } },
    });
    const result = checkBodyReadiness(manifest, (id) => id === "openai");
    expect(result.missingProviders).toEqual(["deepseek", "ollama"]);
  });

  it("无需求人体 hasRequirements=false，任何环境都就绪", () => {
    const result = checkBodyReadiness(body(), () => false);
    expect(result).toEqual({ missingProviders: [], hasRequirements: false });
  });
});
