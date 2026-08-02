import { describe, expect, it } from "vitest";

import { createLlmProvider } from "../src/llm/factory.js";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.js";
import type { LlmProviderId } from "../src/llm/provider.js";
import { AgentLoomError } from "../src/utils/errors.js";

describe("createLlmProvider", () => {
  it("creates an OpenAI-compatible provider", () => {
    const provider = createLlmProvider({
      provider: "openai-compatible",
      apiKey: "test-key",
      baseUrl: "https://example.com/v1",
    });

    expect(provider).toBeInstanceOf(OpenAICompatibleProvider);
    expect(provider.id).toBe("openai-compatible");
  });

  it("returns a clear error for the reserved custom provider", () => {
    expect(() =>
      createLlmProvider({
        provider: "custom",
        apiKey: "test-key",
        baseUrl: "https://example.com/v1",
      }),
    ).toThrow(AgentLoomError);
    expect(() =>
      createLlmProvider({
        provider: "custom",
        apiKey: "test-key",
        baseUrl: "https://example.com/v1",
      }),
    ).toThrow("custom is not implemented yet");
  });

  it("keeps a runtime guard for unsupported provider ids", () => {
    expect(() =>
      createLlmProvider({
        provider: "unknown" as LlmProviderId,
        apiKey: "test-key",
        baseUrl: "https://example.com/v1",
      }),
    ).toThrow("Unsupported AGENT_LOOM_PROVIDER: unknown.");
  });
});
