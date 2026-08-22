import { describe, expect, it } from "vitest";

import { parseModelRef, resolveModelRef } from "../src/config/model-ref.js";
import { WarpcodeError } from "../src/utils/errors.js";
import type { LlmProvider } from "../src/llm/provider.js";
import { DEFAULT_MCP_RUNTIME, type ResolvedConfig } from "../src/config/types.js";

function mockProvider(contextWindow = 128_000): LlmProvider {
  return {
    id: "openai-compatible",
    // 测试不需要真正的流；resolveModelRef 只用到 getContextWindowSize。
    async *streamChat() {
      /* no-op */
    },
    getContextWindowSize: () => contextWindow,
  };
}

function configWith(
  providers: ResolvedConfig["providers"],
  registry: Map<string, LlmProvider>,
): ResolvedConfig {
  return {
    model: "",
    providers,
    registry,
    agents: {},
    permissions: { mode: "default", rules: [] },
    features: { memory: true, todo: true, hooks: true, projectInstructions: true, webSearch: false, lsp: true, projectIndex: true, projectOverview: true, lspDiagnostics: true, references: false },
    runtime: { contextWindow: null, shell: "auto", contextDebug: false },
    mcp: { servers: {}, runtime: { ...DEFAULT_MCP_RUNTIME } },
    lsp: { servers: [], disabledBuiltins: [] } as ResolvedConfig["lsp"],
    references: [],
  };
}

describe("parseModelRef", () => {
  it("splits on the first slash", () => {
    expect(parseModelRef("openai/gpt-4o")).toEqual({ providerId: "openai", modelId: "gpt-4o" });
  });

  it("keeps slashes inside the model id (openrouter style)", () => {
    expect(parseModelRef("openrouter/openai/gpt-5")).toEqual({
      providerId: "openrouter",
      modelId: "openai/gpt-5",
    });
  });

  it("rejects a reference without a slash", () => {
    expect(() => parseModelRef("gpt-4o")).toThrow(/expected "provider\/model"/);
  });

  it("rejects empty provider or model", () => {
    expect(() => parseModelRef("/gpt-4o")).toThrow(WarpcodeError);
    expect(() => parseModelRef("openai/")).toThrow(WarpcodeError);
  });
});

describe("resolveModelRef", () => {
  it("resolves provider, upstream id and context window", () => {
    const provider = mockProvider();
    const registry = new Map([["openai", provider]]);
    const config = configWith({
      openai: {
        id: "openai",
        name: "OpenAI",
        api: "openai-compatible",
        baseURL: "https://api.openai.com/v1",
        headers: {},
        body: {},
        models: {
          "gpt-4o": { name: "GPT-4o", limit: { context: 128_000 } },
        },
        apiKey: "sk",
        missingCredential: false,
        keyless: false,
        contextWindowOverride: null,
      },
    }, registry);
    const resolved = resolveModelRef("openai/gpt-4o", config, registry);
    expect(resolved.provider).toBe(provider);
    expect(resolved.providerId).toBe("openai");
    expect(resolved.modelId).toBe("gpt-4o");
    expect(resolved.upstreamModelId).toBe("gpt-4o");
    expect(resolved.contextWindow).toBe(128_000);
  });

  it("maps upstream id through ModelConfig.id", () => {
    const registry = new Map([["internal", mockProvider()]]);
    const config = configWith({
      internal: {
        id: "internal",
        name: "Internal",
        api: "openai-compatible",
        baseURL: "https://x/v1",
        headers: {},
        body: {},
        models: { chat: { id: "internal-chat-v2", limit: { context: 64_000 } } },
        apiKey: "k",
        missingCredential: false,
        keyless: false,
        contextWindowOverride: null,
      },
    }, registry);
    const resolved = resolveModelRef("internal/chat", config, registry);
    expect(resolved.modelId).toBe("chat");
    expect(resolved.upstreamModelId).toBe("internal-chat-v2");
  });

  it("throws on unknown provider", () => {
    const config = configWith({}, new Map());
    expect(() => resolveModelRef("bogus/m", config, new Map())).toThrow(/unknown provider "bogus"/);
  });

  it("throws a readable error when the provider is missing a credential", () => {
    const config = configWith({
      openrouter: {
        id: "openrouter",
        name: "OpenRouter",
        api: "openai-compatible",
        baseURL: "https://openrouter.ai/api/v1",
        headers: {},
        body: {},
        models: {},
        missingCredential: true,
        keyless: false,
        contextWindowOverride: null,
      },
    }, new Map());
    expect(() => resolveModelRef("openrouter/m", config, new Map())).toThrow(/No credential for provider "openrouter"/);
  });

  it("honors the global context-window override", () => {
    const registry = new Map([["ollama", mockProvider()]]);
    const config = configWith({
      ollama: {
        id: "ollama",
        name: "Ollama",
        api: "openai-compatible",
        baseURL: "http://localhost:11434/v1",
        headers: {},
        body: {},
        models: { llama3: { limit: { context: 8_192 } } },
        missingCredential: false,
        keyless: false,
        contextWindowOverride: 200_000,
      },
    }, registry);
    // 全局覆盖来自 runtime.contextWindow，高于模型声明值。
    config.runtime.contextWindow = 200_000;
    const resolved = resolveModelRef("ollama/llama3", config, registry);
    expect(resolved.contextWindow).toBe(200_000);
  });
});
