import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../src/config/loader.js";
import { setCredential } from "../src/config/auth/store.js";
import { WarpcodeError } from "../src/utils/errors.js";

const ENV_KEYS = [
  "WARPCODE_MODEL",
  "WARPCODE_DISABLE_MEMORY",
  "WARPCODE_DISABLE_TODO",
  "WARPCODE_DISABLE_HOOKS",
  "WARPCODE_DISABLE_PROJECT_INSTRUCTIONS",
  "WARPCODE_CONTEXT_WINDOW",
  "WARPCODE_SHELL",
  "WARPCODE_CONTEXT_DEBUG",
  "OPENAI_API_KEY",
  "WARPCODE_API_KEY_OPENROUTER",
];

let tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
let originalHome: string | undefined;

function makeProject(configText?: string): { cwd: string; authPath: string; home: string } {
  const home = mkdtempSync(join(tmpdir(), "warpcode-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "warpcode-project-"));
  tempDirs.push(home, cwd);
  process.env.HOME = home; // 隔离全局 ~/.warpcode，避免读到开发者本机配置
  mkdirSync(join(cwd, ".warpcode"), { recursive: true });
  if (configText) {
    writeFileSync(join(cwd, ".warpcode", "warpcode.jsonc"), configText, "utf8");
  }
  const authPath = join(home, "auth.json");
  return { cwd, authPath, home };
}

beforeEach(() => {
  originalHome = process.env.HOME;
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (originalHome !== undefined) process.env.HOME = originalHome;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadConfig", () => {
  it("starts from catalog defaults with no jsonc files", () => {
    const { cwd, authPath } = makeProject();
    const config = loadConfig({ cwd, authPath });
    expect(config.providers.openai?.baseURL).toBe("https://api.openai.com/v1");
    expect(config.features.memory).toBe(true);
    expect(config.runtime.shell).toBe("auto");
  });

  it("resolves a built-in provider model when a key is present in env", () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const { cwd, authPath } = makeProject(`{ "model": "openai/gpt-4o" }`);
    const config = loadConfig({ cwd, authPath });
    expect(config.model).toBe("openai/gpt-4o");
    expect(config.providers.openai.apiKey).toBe("sk-test");
    expect(config.providers.openai.missingCredential).toBe(false);
  });

  it("marks a provider missing-credential but does not throw if its model is unused", () => {
    // 没有任何 key，也没有 model 引用 → 启动成功，provider 标记缺失
    const { cwd, authPath } = makeProject(`{ "providers": { "openrouter": {} } }`);
    const config = loadConfig({ cwd, authPath });
    expect(config.providers.openrouter.missingCredential).toBe(true);
  });

  it("throws when a referenced model points at an unknown provider", () => {
    const { cwd, authPath } = makeProject(`{ "model": "bogus/gpt-4o" }`);
    expect(() => loadConfig({ cwd, authPath })).toThrow(/unknown provider "bogus"/);
  });

  it("throws when a custom provider omits api/baseURL", () => {
    const { cwd, authPath } = makeProject(
      `{ "providers": { "internal": { "name": "x" } } }`,
    );
    expect(() => loadConfig({ cwd, authPath })).toThrow(/custom provider must declare/);
  });

  it("applies WARPCODE_MODEL env override over file config", () => {
    const { cwd, authPath } = makeProject(`{ "model": "openai/gpt-4o" }`);
    process.env.WARPCODE_MODEL = "openai/gpt-4o-mini";
    const config = loadConfig({ cwd, authPath });
    expect(config.model).toBe("openai/gpt-4o-mini");
  });

  it("applies WARPCODE_DISABLE_* env overrides", () => {
    const { cwd, authPath } = makeProject();
    process.env.WARPCODE_DISABLE_MEMORY = "1";
    process.env.WARPCODE_DISABLE_HOOKS = "1";
    const config = loadConfig({ cwd, authPath });
    expect(config.features.memory).toBe(false);
    expect(config.features.hooks).toBe(false);
    expect(config.features.todo).toBe(true);
  });

  it("parses JSONC comments and trailing commas", () => {
    const { cwd, authPath } = makeProject(`{
      // 注释
      "model": "openai/gpt-4o",
      "providers": { "openai": {}, },
    }`);
    process.env.OPENAI_API_KEY = "sk";
    const config = loadConfig({ cwd, authPath });
    expect(config.model).toBe("openai/gpt-4o");
  });

  it("reads credential from auth.json via the unified fallback", () => {
    const { cwd, authPath } = makeProject(`{ "model": "openrouter/model-x" }`);
    setCredential("openrouter", "sk-or-test", authPath);
    const config = loadConfig({ cwd, authPath });
    expect(config.providers.openrouter.apiKey).toBe("sk-or-test");
  });

  it("prefers WARPCODE_API_KEY_<ID> over auth.json", () => {
    const { cwd, authPath } = makeProject(`{ "model": "openrouter/model-x" }`);
    setCredential("openrouter", "from-auth", authPath);
    process.env.WARPCODE_API_KEY_OPENROUTER = "from-env";
    const config = loadConfig({ cwd, authPath });
    expect(config.providers.openrouter.apiKey).toBe("from-env");
  });

  it("treats ollama as keyless", () => {
    const { cwd, authPath } = makeProject(`{ "model": "ollama/llama3" }`);
    const config = loadConfig({ cwd, authPath });
    expect(config.providers.ollama.missingCredential).toBe(false);
  });

  it("rejects invalid shell override", () => {
    const { cwd, authPath } = makeProject();
    process.env.WARPCODE_SHELL = "fish";
    expect(() => loadConfig({ cwd, authPath })).toThrow(WarpcodeError);
  });
});
