import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getEffectiveConfig,
  initConfigTemplate,
  listProviders,
  listSelectableModels,
  readRawModel,
  setCredential,
  unsetCredential,
  updateConfigField,
  validateConfigText,
} from "../src/runtime/config.js";

let tempDirs: string[] = [];
let originalHome: string | undefined;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "HOME",
  "OPENAI_API_KEY",
  "WARPCODE_API_KEY_OPENROUTER",
  "WARPCODE_MODEL",
  "WARPCODE_DISABLE_MEMORY",
  "WARPCODE_DISABLE_TODO",
  "WARPCODE_DISABLE_HOOKS",
  "WARPCODE_DISABLE_PROJECT_INSTRUCTIONS",
  "WARPCODE_CONTEXT_WINDOW",
  "WARPCODE_SHELL",
  "WARPCODE_CONTEXT_DEBUG",
  "WARPCODE_API_KEY_ARK",
];

function makeWorkspace(): { home: string; cwd: string } {
  const home = mkdtempSync(join(tmpdir(), "warpcode-facade-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "warpcode-facade-proj-"));
  tempDirs.push(home, cwd);
  return { home, cwd };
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
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("runtime config facade", () => {
  it("getEffectiveConfig loads catalog defaults", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home; // 隔离开发者真实的 ~/.warpcode
    const config = getEffectiveConfig(cwd);
    expect(config.providers.openai).toBeDefined();
    expect(config.features.memory).toBe(true);
  });

  it("setCredential/unsetCredential round-trips through auth.json", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    setCredential("openrouter", "sk-facade");
    const before = listProviders(cwd).find((p) => p.id === "openrouter");
    expect(before?.hasCredential).toBe(true);
    unsetCredential("openrouter");
    const after = listProviders(cwd).find((p) => p.id === "openrouter");
    expect(after?.hasCredential).toBe(false);
  });

  it("listProviders marks builtin providers and keyless ollama as having credential", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    const providers = listProviders(cwd);
    const ollama = providers.find((p) => p.id === "ollama");
    const openai = providers.find((p) => p.id === "openai");
    expect(ollama?.builtin).toBe(true);
    expect(ollama?.hasCredential).toBe(true); // keyless
    expect(openai?.builtin).toBe(true);
    expect(openai?.hasCredential).toBe(false); // no key in env/auth
  });

  it("listProviders tags scope: builtin / user(global) / project, project wins", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    // 全局层定义一个自定义 provider（user scope）。
    mkdirSync(join(home, ".warpcode"), { recursive: true });
    writeFileSync(join(home, ".warpcode", "warpcode.jsonc"), JSON.stringify({
      providers: {
        "user-co": { api: "openai-compatible", baseURL: "https://user.example.com" },
        // 覆盖内置 openrouter 的 baseURL（user override）。
        openrouter: { baseURL: "https://user-router.example.com" },
      },
    }), "utf8");
    // 项目层定义另一个自定义 provider，并用项目层再次覆盖 openrouter（project override 胜出）。
    mkdirSync(join(cwd, ".warpcode"), { recursive: true });
    writeFileSync(join(cwd, ".warpcode", "warpcode.jsonc"), JSON.stringify({
      model: "openai/gpt-4o",
      providers: {
        "proj-co": { api: "openai-compatible", baseURL: "https://proj.example.com" },
        openrouter: { baseURL: "https://proj-router.example.com" },
      },
    }), "utf8");

    const providers = listProviders(cwd);
    const byId = Object.fromEntries(providers.map((p) => [p.id, p]));
    // 未被任何 jsonc 提及的内置 provider = builtin。
    expect(byId["openai"]?.scope).toBe("builtin");
    // 仅全局层定义 = user。
    expect(byId["user-co"]?.scope).toBe("user");
    expect(byId["user-co"]?.builtin).toBe(false);
    // 仅项目层定义 = project。
    expect(byId["proj-co"]?.scope).toBe("project");
    // 两层都覆盖内置 openrouter，project 胜出 = project，且生效值是项目层。
    expect(byId["openrouter"]?.scope).toBe("project");
    expect(byId["openrouter"]?.baseURL).toBe("https://proj-router.example.com");
    expect(byId["openrouter"]?.builtin).toBe(true);
  });

  it("validateConfigText accepts valid JSONC and rejects unknown fields", () => {
    expect(validateConfigText(`{ "model": "openai/gpt-4o" }`)).toEqual([]);
    const errors = validateConfigText(`{ "memroy": false }`);
    expect(errors.some((e) => /unknown field "memroy"/.test(e.message))).toBe(true);
  });

  it("validateConfigText reports JSONC syntax errors", () => {
    const errors = validateConfigText(`{ "model": `);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.message).toMatch(/syntax error/i);
  });

  it("initConfigTemplate writes a project-level template and refuses overwrite without force", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    const path = initConfigTemplate(cwd);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain('"$schema"');
    expect(() => initConfigTemplate(cwd)).toThrow(/already exists/);
    // force 覆盖成功
    expect(() => initConfigTemplate(cwd, { force: true })).not.toThrow();
  });

  it("initConfigTemplate can write global config", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    const path = initConfigTemplate(cwd, { global: true });
    expect(path).toBe(join(home, ".warpcode", "warpcode.jsonc"));
    expect(existsSync(path)).toBe(true);
  });

  it("updateConfigField patches a field while preserving existing comments", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    const projectDir = join(cwd, ".warpcode");
    mkdirSync(projectDir, { recursive: true });
    const file = join(projectDir, "warpcode.jsonc");
    writeFileSync(
      file,
      `{
  // 我的默认模型
  "model": "openai/gpt-4o"
}
`,
      "utf8",
    );

    updateConfigField(cwd, "project", ["model"], "openai/gpt-4o-mini");

    const updated = readFileSync(file, "utf8");
    expect(updated).toContain("// 我的默认模型"); // 注释保留
    expect(updated).toContain('"model": "openai/gpt-4o-mini"');
    // 结果是合法配置
    expect(validateConfigText(updated)).toEqual([]);
  });

  it("updateConfigField creates the file when it does not exist", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    updateConfigField(cwd, "project", ["model"], "openai/gpt-4o");
    const config = getEffectiveConfig(cwd);
    expect(config.model).toBe("openai/gpt-4o");
  });

  it("updateConfigField rejects invalid values without writing", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    expect(() => updateConfigField(cwd, "project", ["model"], "no-slash")).toThrow();
    const projectFile = join(cwd, ".warpcode", "warpcode.jsonc");
    expect(existsSync(projectFile)).toBe(false);
  });

  it("readRawModel returns the declared model even when loadConfig fails on unknown provider", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    // model 指向一个未定义的 provider：schema 能过（有斜杠），但 loader 解析时报 unknown provider。
    const projectDir = join(cwd, ".warpcode");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "warpcode.jsonc"),
      '{ "model": "deepseek-openai/deepseek-v4-flash" }\n',
      "utf8",
    );
    // getEffectiveConfig 抛错（配置坏掉），但 readRawModel 仍能从原文取回坏值供设置页回显。
    expect(() => getEffectiveConfig(cwd)).toThrow();
    expect(readRawModel(cwd)).toBe("deepseek-openai/deepseek-v4-flash");
  });

  it("readRawModel prefers WARPCODE_MODEL over files", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    process.env.WARPCODE_MODEL = "openai/gpt-4o";
    expect(readRawModel(cwd)).toBe("openai/gpt-4o");
  });

  it("listSelectableModels lists catalog models + jsonc-declared models and marks credentials", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    // openai 有 key（catalog 模型应 hasCredential=true）；openrouter 无 key（应 false）。
    process.env.OPENAI_API_KEY = "sk-test";
    mkdirSync(join(cwd, ".warpcode"), { recursive: true });
    writeFileSync(
      join(cwd, ".warpcode", "warpcode.jsonc"),
      `{
        "model": "openrouter/custom-model",
        "providers": {
          "openrouter": {},
          "internal": {
            "api": "openai-compatible",
            "baseURL": "http://localhost:8000/v1",
            "models": { "local-one": { "name": "Local One" } }
          }
        }
      }
`,
      "utf8",
    );

    const models = listSelectableModels(cwd);
    const byRef = new Map(models.map((m) => [m.ref, m]));

    // catalog 内置模型
    expect(byRef.get("openai/gpt-4o")?.hasCredential).toBe(true);
    // jsonc 声明的模型
    expect(byRef.get("internal/local-one")?.modelName).toBe("Local One");
    // 未声明 models 的 provider：默认模型仍应被并入（即使它没在 models map 里）
    expect(byRef.has("openrouter/custom-model")).toBe(true);
    expect(byRef.get("openrouter/custom-model")?.hasCredential).toBe(false);
  });

  it("dedupes default model against a declared entry whose upstream id matches (alias vs id)", () => {
    const { home, cwd } = makeWorkspace();
    process.env.HOME = home;
    process.env.WARPCODE_API_KEY_ARK = "ark-key";
    mkdirSync(join(cwd, ".warpcode"), { recursive: true });
    // 别名小写、上游 id 大写；默认模型裸写上游 id——两者是同一个上游模型，下拉不能出现两次。
    writeFileSync(
      join(cwd, ".warpcode", "warpcode.jsonc"),
      `{
        "model": "ark/Doubao-Seed-2.1-turbo",
        "providers": {
          "ark": {
            "api": "openai-compatible",
            "baseURL": "https://ark.example/v3",
            "models": {
              "doubao-Seed-2.1-turbo": { "id": "Doubao-Seed-2.1-turbo", "limit": { "context": 256000 } }
            }
          }
        }
      }
`,
      "utf8",
    );

    const models = listSelectableModels(cwd);
    const arkModels = models.filter((m) => m.providerId === "ark");

    // 只应有一个条目，且规范到别名 ref，并保留正确的上游 id。
    expect(arkModels).toHaveLength(1);
    expect(arkModels[0]?.ref).toBe("ark/doubao-Seed-2.1-turbo");
    expect(arkModels[0]?.upstreamModelId).toBe("Doubao-Seed-2.1-turbo");
  });
});
