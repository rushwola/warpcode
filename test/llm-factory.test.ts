import { describe, expect, it } from "vitest";

import { createLlmProvider } from "../src/llm/factory.js";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.js";
import type { ResolvedProviderConfig } from "../src/config/types.js";

function resolved(overrides: Partial<ResolvedProviderConfig> = {}): ResolvedProviderConfig {
  return {
    id: "openai",
    name: "OpenAI",
    api: "openai-compatible",
    baseURL: "https://example.com/v1",
    headers: {},
    body: {},
    models: {},
    apiKey: "test-key",
    missingCredential: false,
    keyless: false,
    contextWindowOverride: null,
    ...overrides,
  };
}

describe("createLlmProvider", () => {
  it("creates an OpenAI-compatible provider", () => {
    const provider = createLlmProvider(resolved());
    expect(provider).toBeInstanceOf(OpenAICompatibleProvider);
    expect(provider.id).toBe("openai-compatible");
  });

  it("uses declared model context windows", () => {
    const provider = createLlmProvider(
      resolved({
        models: { "gpt-4o": { limit: { context: 128_000 } } },
      }),
    );
    expect(provider.getContextWindowSize("gpt-4o")).toBe(128_000);
  });

  it("honors the global context window override", () => {
    const provider = createLlmProvider(
      resolved({ contextWindowOverride: 64_000 }),
    );
    expect(provider.getContextWindowSize("gpt-4o")).toBe(64_000);
  });
});
