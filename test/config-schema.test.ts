import { describe, expect, it } from "vitest";

import { validateConfig, parseJsonc } from "../src/config/schema.js";

describe("parseJsonc", () => {
  it("parses comments and trailing commas", () => {
    const text = `{
      // 行注释
      "model": "openai/gpt-4o",
      "providers": { "openai": {}, },
    }`;
    expect(parseJsonc(text)).toEqual({
      model: "openai/gpt-4o",
      providers: { openai: {} },
    });
  });

  it("reports line and column on syntax error", () => {
    const text = `{
  "model": "openai/gpt-4o",
  "providers": { "openai": {} }
  invalid here
}`;
    expect(() => parseJsonc(text, "warpcode.jsonc")).toThrow(/warpcode\.jsonc:4:3/);
  });
});

describe("validateConfig", () => {
  it("accepts a minimal valid config", () => {
    const { errors } = validateConfig({
      model: "openai/gpt-4o",
      providers: { openai: {} },
    });
    expect(errors).toEqual([]);
  });

  it("accepts $schema metadata field and ignores it", () => {
    const { errors } = validateConfig({
      $schema: "https://example.com/schema.json",
      model: "openai/gpt-4o",
    });
    expect(errors).toEqual([]);
  });

  it("rejects unknown top-level fields with path", () => {
    const { errors } = validateConfig({ memroy: true });
    expect(errors[0]?.path).toBe("memroy");
    expect(errors[0]?.message).toMatch(/unknown field/);
  });

  it("rejects unknown nested provider fields", () => {
    const { errors } = validateConfig({
      providers: { internal: { base_url: "x" } },
    });
    expect(errors.some((e) => e.path === "providers.internal.base_url")).toBe(true);
  });

  it("rejects model without a slash", () => {
    const { errors } = validateConfig({ model: "gpt-4o" });
    expect(errors[0]?.path).toBe("model");
    expect(errors[0]?.message).toMatch(/provider\/model/);
  });

  it("rejects invalid provider id characters", () => {
    const { errors } = validateConfig({ providers: { "Bad_Id": {} } });
    expect(errors[0]?.path).toBe("providers.Bad_Id");
  });

  it("rejects wrong field types with paths", () => {
    const { errors } = validateConfig({
      providers: { openai: { baseURL: 123 } },
      features: { memory: "yes" },
      runtime: { shell: "fish" },
      model: 123,
    });
    const paths = errors.map((e) => e.path);
    expect(paths).toContain("providers.openai.baseURL");
    expect(paths).toContain("features.memory");
    expect(paths).toContain("runtime.shell");
    expect(paths).toContain("model");
  });

  it("accepts a full-featured config with no errors", () => {
    const { errors } = validateConfig({
      model: "anthropic/claude-sonnet-4",
      providers: {
        anthropic: {},
        internal: {
          name: "Internal",
          api: "openai-compatible",
          baseURL: "https://llm.example/v1",
          env: ["INTERNAL_KEY"],
          request: { headers: { "X-Org": "{env:ORG_ID}" } },
          models: { chat: { id: "chat-v2", limit: { context: 256000 } } },
        },
      },
      agents: { subagent: { model: "anthropic/claude-haiku-4" } },
      permissions: { defaultMode: "acceptEdits", modes: { default: { rules: [] } } },
      features: { memory: true, todo: true, hooks: false, projectInstructions: true, webSearch: false },
      runtime: { contextWindow: null, shell: "auto", contextDebug: false },
      webSearch: { provider: "tavily", credentialRef: "tavily" },
    });
    expect(errors).toEqual([]);
  });

  it("validates the permissions segment through the shared parser", () => {
    const { errors } = validateConfig({
      permissions: { defaultMode: "bogus" },
    });
    expect(errors.some((e) => e.path === "permissions")).toBe(true);
  });
});
