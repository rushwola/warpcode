import { describe, expect, it } from "vitest";

import { listCatalogProviders } from "../src/config/catalog/index.js";
import { mergeConfigs } from "../src/config/merge.js";

const catalogs = listCatalogProviders();

describe("mergeConfigs", () => {
  it("uses catalog defaults when no user config exists", () => {
    const merged = mergeConfigs(catalogs, undefined, undefined);
    expect(merged.providers.openai?.baseURL).toBe("https://api.openai.com/v1");
    expect(merged.providers.openai?.models?.["gpt-4o"]?.limit?.context).toBe(128_000);
  });

  it("lets user patch a built-in provider's model limit", () => {
    const merged = mergeConfigs(catalogs, undefined, {
      providers: { openrouter: { models: { "gpt-5": { limit: { context: 128_000, output: 32_768 } } } } },
    });
    expect(merged.providers.openrouter?.baseURL).toBe("https://openrouter.ai/api/v1");
    expect(merged.providers.openrouter?.models?.["gpt-5"]?.limit?.context).toBe(128_000);
  });

  it("deep-merges headers but replaces env arrays wholesale", () => {
    const merged = mergeConfigs(catalogs, {
      providers: {
        internal: {
          api: "openai-compatible",
          baseURL: "https://global.example/v1",
          env: ["GLOBAL_KEY"],
          request: { headers: { "X-Env": "global" } },
        },
      },
    }, {
      providers: {
        internal: {
          request: { headers: { "X-Project": "project" } },
        },
      },
    });
    expect(merged.providers.internal?.baseURL).toBe("https://global.example/v1");
    expect(merged.providers.internal?.env).toEqual(["GLOBAL_KEY"]);
    expect(merged.providers.internal?.request?.headers).toEqual({
      "X-Env": "global",
      "X-Project": "project",
    });
  });

  it("project config overrides global scalar model", () => {
    const merged = mergeConfigs(catalogs, { model: "openai/gpt-4o" }, { model: "openai/gpt-4o-mini" });
    expect(merged.model).toBe("openai/gpt-4o-mini");
  });

  it("project permissions replace global permissions wholesale", () => {
    const merged = mergeConfigs(catalogs, {
      permissions: { defaultMode: "default", modes: { default: { rules: [] } } },
    }, {
      permissions: { defaultMode: "acceptEdits" },
    });
    expect(merged.permissions?.defaultMode).toBe("acceptEdits");
    expect(merged.permissions?.modes).toBeUndefined();
  });

  it("merges features field by field", () => {
    const merged = mergeConfigs(catalogs, { features: { memory: false } }, { features: { todo: false } });
    expect(merged.features.memory).toBe(false);
    expect(merged.features.todo).toBe(false);
    expect(merged.features.hooks).toBe(true);
  });

  it("maps a custom model id through ModelConfig.id", () => {
    const merged = mergeConfigs(catalogs, undefined, {
      providers: {
        internal: {
          api: "openai-compatible",
          baseURL: "https://llm.example/v1",
          models: { chat: { id: "internal-chat-v2" } },
        },
      },
    });
    expect(merged.providers.internal?.models?.chat?.id).toBe("internal-chat-v2");
  });
});
