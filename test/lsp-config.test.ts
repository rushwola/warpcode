/**
 * LSP 配置层测试（PR-5，spec §4 / §16 PR-5）。
 *
 * 覆盖：
 *   - schema 拒绝未知字段、自定义 server 缺 command/extensions 报错（带 JSON 路径）；
 *   - loader 归约 enabled（默认 true，enabled:false 被过滤）；
 *   - 内置 id 可 partial 覆盖（只写 extensions 不要求 command）；
 *   - 自定义 id 成为 server（builtin=false）；
 *   - WARPCODE_DISABLE_LSP=1 关 features.lsp；
 *   - env ${env:VAR} 插值作用于 lsp.servers.<id>.env。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseJsonc, validateConfig } from "../src/config/schema.js";

// schema 校验不依赖 ~/.warpcode，可直接用；validateConfig 收集全部错误而不抛。
function validate(text: string) {
  const parsed = parseJsonc(text, "test.jsonc");
  return validateConfig(parsed).errors;
}

// 注意：loadConfig 在模块求值期经 os.homedir() 缓存 HOME，必须在设置临时 HOME 之后
// 再动态 import，否则会读到开发者本机的 ~/.warpcode/warpcode.jsonc（与 mcp-config 测试同法）。
async function loadConfigFresh(cwd: string) {
  const { loadConfig } = await import("../src/config/loader.js");
  return loadConfig({ cwd });
}

const ENV_KEYS = [
  "WARPCODE_DISABLE_LSP",
  "MY_LSP_TOKEN",
  "WARPCODE_MODEL",
  "WARPCODE_API_KEY",
  "HOME",
];

let tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
let originalHome: string | undefined;

function makeProject(configText?: string): { cwd: string; home: string } {
  const home = mkdtempSync(join(tmpdir(), "warpcode-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "warpcode-project-"));
  tempDirs.push(home, cwd);
  process.env.HOME = home;
  mkdirSync(join(cwd, ".warpcode"), { recursive: true });
  if (configText) {
    writeFileSync(join(cwd, ".warpcode", "warpcode.jsonc"), configText, "utf8");
  }
  return { cwd, home };
}

beforeEach(() => {
  originalHome = process.env.HOME;
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // 项目根 .env 可能含 WARPCODE_MODEL；config/env.ts 只在变量为 undefined 时填入，
  // 故置空串（非 undefined）阻止它从 .env 灌值，applyEnvOverrides 也会跳过空串。
  process.env.WARPCODE_MODEL = "";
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

describe("LSP config schema", () => {
  it("rejects unknown top-level and server fields with JSON paths", () => {
    const errors = validate(`{
      "lsp": {
        "servers": {
          "typescript": { "enabled": true, "bogus": 1 }
        }
      }
    }`);
    expect(errors.some((e) => e.path === "lsp.servers.typescript.bogus" && /bogus/.test(e.message))).toBe(true);
  });

  it("requires command + extensions for custom (non-builtin) servers", () => {
    const errors = validate(`{
      "lsp": {
        "servers": {
          "my-custom": { "enabled": true }
        }
      }
    }`);
    expect(errors.some((e) => e.path === "lsp.servers.my-custom" && /command/.test(e.message))).toBe(true);
    expect(errors.some((e) => e.path === "lsp.servers.my-custom" && /extensions/.test(e.message))).toBe(true);
  });

  it("accepts a built-in server partial override without command", () => {
    const errors = validate(`{
      "lsp": { "servers": { "gopls": { "enabled": false } } }
    }`);
    expect(errors).toHaveLength(0);
  });
});

describe("loadConfig lsp resolution", () => {
  it("defaults features.lsp=true and an empty server override list", async () => {
    const { cwd } = makeProject();
    const config = await loadConfigFresh(cwd);
    expect(config.features.lsp).toBe(true);
    expect(config.lsp.servers).toEqual([]);
  });

  it("filters enabled:false and marks builtin vs custom", async () => {
    const { cwd } = makeProject(JSON.stringify({
      model: "openai/gpt-4o",
      lsp: {
        servers: {
          gopls: { enabled: false },
          typescript: { extensions: [".mts"] },
          "my-lsp": {
            command: "my-lsp-bin",
            args: ["--stdio"],
            extensions: [".my"],
          },
        },
      },
    }));
    const config = await loadConfigFresh(cwd);
    const ids = config.lsp.servers.map((s) => s.id);
    // gopls 被 enabled:false 过滤掉，但 id 留在 disabledBuiltins 供 catalog 跳过（不会被默认补回）
    expect(ids).not.toContain("gopls");
    expect(config.lsp.disabledBuiltins.map((d) => d.id)).toContain("gopls");
    expect(ids).toContain("typescript");
    expect(ids).toContain("my-lsp");

    const ts = config.lsp.servers.find((s) => s.id === "typescript")!;
    expect(ts.builtin).toBe(true);
    // 内置 server 不要求 command：未覆盖时 command 为 undefined（catalog 提供默认）
    expect(ts.command).toBeUndefined();
    expect(ts.extensions).toEqual([".mts"]);

    const custom = config.lsp.servers.find((s) => s.id === "my-lsp")!;
    expect(custom.builtin).toBe(false);
    expect(custom.command).toBe("my-lsp-bin");
    expect(custom.args).toEqual(["--stdio"]);
  });

  it("WARPCODE_DISABLE_LSP=1 turns features.lsp off", async () => {
    process.env.WARPCODE_DISABLE_LSP = "1";
    const { cwd } = makeProject();
    const config = await loadConfigFresh(cwd);
    expect(config.features.lsp).toBe(false);
  });

  it("interpolates ${env:VAR} in lsp server env", async () => {
    process.env.MY_LSP_TOKEN = "secret-123";
    const { cwd } = makeProject(JSON.stringify({
      model: "openai/gpt-4o",
      lsp: {
        servers: {
          "my-lsp": {
            command: "my-lsp-bin",
            extensions: [".my"],
            env: { TOKEN: "${env:MY_LSP_TOKEN}" },
          },
        },
      },
    }));
    const config = await loadConfigFresh(cwd);
    const server = config.lsp.servers.find((s) => s.id === "my-lsp")!;
    expect(server.env.TOKEN).toBe("secret-123");
  });

  it("tags a project-only custom server scope=project", async () => {
    const { cwd } = makeProject(JSON.stringify({
      model: "openai/gpt-4o",
      lsp: {
        servers: {
          "my-lsp": { command: "my-lsp-bin", extensions: [".my"] },
        },
      },
    }));
    const config = await loadConfigFresh(cwd);
    const server = config.lsp.servers.find((s) => s.id === "my-lsp")!;
    expect(server.scope).toBe("project");
    expect(server.builtin).toBe(false);
  });

  it("tags a user-only (global) server scope=user", async () => {
    const { cwd, home } = makeProject();
    mkdirSync(join(home, ".warpcode"), { recursive: true });
    writeFileSync(join(home, ".warpcode", "warpcode.jsonc"), JSON.stringify({
      model: "openai/gpt-4o",
      lsp: {
        servers: {
          "my-lsp": { command: "global-lsp-bin", extensions: [".my"] },
        },
      },
    }), "utf8");
    const config = await loadConfigFresh(cwd);
    const server = config.lsp.servers.find((s) => s.id === "my-lsp")!;
    expect(server.scope).toBe("user");
    expect(server.command).toBe("global-lsp-bin");
  });

  it("project layer wins when both layers define the same server (scope=project, merged)", async () => {
    const { cwd, home } = makeProject(JSON.stringify({
      model: "openai/gpt-4o",
      lsp: {
        servers: {
          typescript: { extensions: [".mts"] },
        },
      },
    }));
    mkdirSync(join(home, ".warpcode"), { recursive: true });
    writeFileSync(join(home, ".warpcode", "warpcode.jsonc"), JSON.stringify({
      lsp: {
        servers: {
          typescript: { extensions: [".tsx"] },
        },
      },
    }), "utf8");
    const config = await loadConfigFresh(cwd);
    const ts = config.lsp.servers.find((s) => s.id === "typescript")!;
    // project 覆盖 global，scope 标 project；extensions 取 project 层值。
    expect(ts.scope).toBe("project");
    expect(ts.extensions).toEqual([".mts"]);
  });

  it("records scope on disabled builtins", async () => {
    const { cwd } = makeProject(JSON.stringify({
      model: "openai/gpt-4o",
      lsp: { servers: { gopls: { enabled: false } } },
    }));
    const config = await loadConfigFresh(cwd);
    const gopls = config.lsp.disabledBuiltins.find((d) => d.id === "gopls")!;
    expect(gopls.scope).toBe("project");
  });
});
