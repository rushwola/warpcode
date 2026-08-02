import { afterEach, describe, expect, it } from "vitest";

import { loadEnv } from "../src/config/env.js";
import { AgentLoomError } from "../src/utils/errors.js";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("environment config", () => {
  it("loads provider-neutral LOOPFORGE configuration", () => {
    process.env.AGENT_LOOM_PROVIDER = "openai-compatible";
    process.env.AGENT_LOOM_API_KEY = "test-key";
    process.env.AGENT_LOOM_MODEL = "test-model";
    process.env.AGENT_LOOM_BASE_URL = "https://example.com/v1";
    // 清掉可选配置，确保断言不受开发者本地 .env 影响。
    delete process.env.AGENT_LOOM_WEB_SEARCH_PROVIDER;
    delete process.env.AGENT_LOOM_WEB_SEARCH_API_KEY;
    delete process.env.AGENT_LOOM_WEB_SEARCH_BASE_URL;
    delete process.env.AGENT_LOOM_CONTEXT_WINDOW;

    expect(loadEnv()).toEqual({
      provider: "openai-compatible",
      apiKey: "test-key",
      model: "test-model",
      baseUrl: "https://example.com/v1",
      webSearch: undefined,
      contextWindow: undefined,
    });
  });

  it("loads optional web search config when a provider is set", () => {
    process.env.AGENT_LOOM_API_KEY = "test-key";
    process.env.AGENT_LOOM_MODEL = "test-model";
    process.env.AGENT_LOOM_BASE_URL = "https://example.com/v1";
    process.env.AGENT_LOOM_WEB_SEARCH_PROVIDER = "tavily";
    process.env.AGENT_LOOM_WEB_SEARCH_API_KEY = "tvly-test";
    delete process.env.AGENT_LOOM_WEB_SEARCH_BASE_URL;

    expect(loadEnv().webSearch).toEqual({
      provider: "tavily",
      apiKey: "tvly-test",
      baseUrl: undefined,
    });
  });

  it("throws when web search provider is set without an api key", () => {
    process.env.AGENT_LOOM_API_KEY = "test-key";
    process.env.AGENT_LOOM_MODEL = "test-model";
    process.env.AGENT_LOOM_BASE_URL = "https://example.com/v1";
    process.env.AGENT_LOOM_WEB_SEARCH_PROVIDER = "tavily";
    delete process.env.AGENT_LOOM_WEB_SEARCH_API_KEY;

    expect(() => loadEnv()).toThrow("AGENT_LOOM_WEB_SEARCH_API_KEY");
  });

  it("uses openai-compatible as the default provider", () => {
    delete process.env.AGENT_LOOM_PROVIDER;
    process.env.AGENT_LOOM_API_KEY = "test-key";
    process.env.AGENT_LOOM_MODEL = "test-model";
    process.env.AGENT_LOOM_BASE_URL = "https://example.com/v1";

    expect(loadEnv().provider).toBe("openai-compatible");
  });

  it("throws a AgentLoomError when required config is missing", () => {
    delete process.env.AGENT_LOOM_API_KEY;
    process.env.AGENT_LOOM_MODEL = "test-model";
    process.env.AGENT_LOOM_BASE_URL = "https://example.com/v1";

    expect(() => loadEnv()).toThrow(AgentLoomError);
    expect(() => loadEnv()).toThrow("AGENT_LOOM_API_KEY");
  });
});
