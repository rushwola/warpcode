import { afterEach, describe, expect, it } from "vitest";

import { loadEnv } from "../src/config/env.js";
import { LoopForgeError } from "../src/utils/errors.js";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("environment config", () => {
  it("loads provider-neutral LOOPFORGE configuration", () => {
    process.env.LOOPFORGE_PROVIDER = "openai-compatible";
    process.env.LOOPFORGE_API_KEY = "test-key";
    process.env.LOOPFORGE_MODEL = "test-model";
    process.env.LOOPFORGE_BASE_URL = "https://example.com/v1";

    expect(loadEnv()).toEqual({
      provider: "openai-compatible",
      apiKey: "test-key",
      model: "test-model",
      baseUrl: "https://example.com/v1",
    });
  });

  it("uses openai-compatible as the default provider", () => {
    delete process.env.LOOPFORGE_PROVIDER;
    process.env.LOOPFORGE_API_KEY = "test-key";
    process.env.LOOPFORGE_MODEL = "test-model";
    process.env.LOOPFORGE_BASE_URL = "https://example.com/v1";

    expect(loadEnv().provider).toBe("openai-compatible");
  });

  it("throws a LoopForgeError when required config is missing", () => {
    delete process.env.LOOPFORGE_API_KEY;
    process.env.LOOPFORGE_MODEL = "test-model";
    process.env.LOOPFORGE_BASE_URL = "https://example.com/v1";

    expect(() => loadEnv()).toThrow(LoopForgeError);
    expect(() => loadEnv()).toThrow("LOOPFORGE_API_KEY");
  });
});
