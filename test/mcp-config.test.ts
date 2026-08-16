import { describe, expect, it } from "vitest";

import { parseMcpJson } from "../src/config/mcp-json.js";
import { interpolateMcpStrings } from "../src/config/mcp-interpolation.js";
import { mergeMcpServers } from "../src/config/merge.js";
import { parseJsonc, validateConfig } from "../src/config/schema.js";
import type { McpConfig } from "../src/config/types.js";

/** 把 warpcode.jsonc 文本直接走 schema 校验器，取出 mcp 段。 */
function parseMcpFromJsonc(text: string): { mcp?: McpConfig; errors: number } {
  const raw = parseJsonc(text);
  const { config, errors } = validateConfig(raw);
  return { mcp: config.mcp, errors: errors.length };
}

describe("parseMcpJson (.mcp.json 标准格式)", () => {
  it("从 mcpServers 推断 stdio 与 http transport", () => {
    const { servers, warnings } = parseMcpJson({
      mcpServers: {
        github: { command: "npx", args: ["-y", "github-mcp"] },
        linear: { url: "https://mcp.linear.app", headers: { Authorization: "Bearer x" } },
      },
    });
    expect(warnings).toEqual([]);
    expect(servers.github).toMatchObject({ transport: "stdio", command: "npx", args: ["-y", "github-mcp"] });
    expect(servers.linear).toMatchObject({ transport: "http", url: "https://mcp.linear.app" });
  });

  it("同时缺 command 和 url、或两者都有时 warn 并跳过", () => {
    const { servers, warnings } = parseMcpJson({
      mcpServers: {
        neither: { args: [] },
        both: { command: "x", url: "http://y" },
      },
    });
    expect(Object.keys(servers)).toEqual([]);
    expect(warnings).toHaveLength(2);
  });

  it("顶层不是对象、或 mcpServers 不是对象时 warn 不抛", () => {
    expect(parseMcpJson("bad").warnings.length).toBeGreaterThan(0);
    expect(parseMcpJson({ mcpServers: [] }).warnings.length).toBeGreaterThan(0);
    expect(parseMcpJson({}).warnings).toEqual([]);
  });

  it("非字符串数组的 args 只 warn 并丢弃该字段", () => {
    const { servers, warnings } = parseMcpJson({
      mcpServers: { s: { command: "x", args: [1, 2] } },
    });
    expect(servers.s).toMatchObject({ transport: "stdio", command: "x" });
    expect(servers.s.transport).toBe("stdio");
    if (servers.s.transport === "stdio") {
      expect(servers.s.args).toBeUndefined();
    }
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("兼容少数工具用的 servers key", () => {
    const { servers } = parseMcpJson({ servers: { s: { command: "x" } } });
    expect(servers.s).toMatchObject({ transport: "stdio", command: "x" });
  });
});

describe("interpolateMcpStrings (统一语法 + 向后兼容)", () => {
  it("同时识别推荐的 ${env:VAR} 与旧语法 {env:VAR}", () => {
    process.env.MCP_TEST_A = "alpha";
    process.env.MCP_TEST_B = "beta";
    const { value, warnings } = interpolateMcpStrings(
      {
        a: "prefix-${env:MCP_TEST_A}-suffix",
        b: "x{env:MCP_TEST_B}y",
      },
      "mcp.servers.s.env",
    );
    expect(value).toEqual({ a: "prefix-alpha-suffix", b: "xbetay" });
    expect(warnings).toEqual([]);
    delete process.env.MCP_TEST_A;
    delete process.env.MCP_TEST_B;
  });

  it("缺失变量替换为空串并告警", () => {
    const UNLIKELY = "MCP_VAR_THAT_DOES_NOT_EXIST_12345";
    delete process.env[UNLIKELY];
    const { value, warnings } = interpolateMcpStrings(
      { k: `\${env:${UNLIKELY}}` },
      "mcp.servers.s.env",
    );
    expect(value.k).toBe("");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toContain(UNLIKELY);
  });
});

describe("mergeMcpServers (三源合并优先级)", () => {
  it("项目 jsonc > 全局 jsonc > .mcp.json，同名整条替换", () => {
    const mcpJson = {
      a: { transport: "stdio" as const, command: "from-json" },
      b: { transport: "stdio" as const, command: "from-json-b" },
    };
    const globalMcp: McpConfig = {
      servers: {
        a: { transport: "stdio", command: "from-global" },
        c: { transport: "http", url: "http://global-c" },
      },
    };
    const projectMcp: McpConfig = {
      servers: { a: { transport: "http", url: "http://project-a" } },
    };

    const { servers } = mergeMcpServers(globalMcp, projectMcp, mcpJson);

    expect(servers.a).toMatchObject({ transport: "http", url: "http://project-a", source: "project-jsonc" });
    expect(servers.b).toMatchObject({ command: "from-json-b", source: "mcp-json" });
    expect(servers.c).toMatchObject({ url: "http://global-c", source: "global-jsonc" });
  });

  it("runtime 阈值就近取项目级", () => {
    expect(mergeMcpServers({ servers: {}, runtime: { deferThreshold: 1 } }, { servers: {}, runtime: { deferThreshold: 2 } }, {}).runtime)
      .toEqual({ deferThreshold: 2 });
    expect(mergeMcpServers({ servers: {}, runtime: { deferThreshold: 1 } }, undefined, {}).runtime)
      .toEqual({ deferThreshold: 1 });
    expect(mergeMcpServers(undefined, undefined, {}).runtime).toBeUndefined();
  });
});

describe("schema: mcp 段严格校验", () => {
  it("拒绝未知顶层字段、未知 server 字段", () => {
    const { errors } = parseMcpFromJsonc(`{
      "mcp": {
        "servers": { "s": { "transport": "stdio", "command": "x", "bogus": 1 } },
        "extra": true
      }
    }`);
    expect(errors).toBeGreaterThanOrEqual(2);
  });

  it("stdio 缺 command、http 缺 url 报错", () => {
    expect(parseMcpFromJsonc(`{ "mcp": { "servers": { "s": { "transport": "stdio" } } } }`).errors).toBeGreaterThan(0);
    expect(parseMcpFromJsonc(`{ "mcp": { "servers": { "s": { "transport": "http" } } } }`).errors).toBeGreaterThan(0);
  });

  it("transport 可省略：按 command/url 推断（与 .mcp.json 一致，便于原样粘贴）", () => {
    const stdio = parseMcpFromJsonc(`{ "mcp": { "servers": { "s": { "command": "x", "args": ["-y"] } } } }`);
    expect(stdio.errors).toBe(0);
    expect(stdio.mcp!.servers.s).toMatchObject({ transport: "stdio", command: "x", args: ["-y"] });

    const http = parseMcpFromJsonc(`{ "mcp": { "servers": { "s": { "url": "https://x/mcp" } } } }`);
    expect(http.errors).toBe(0);
    expect(http.mcp!.servers.s).toMatchObject({ transport: "http", url: "https://x/mcp" });
  });

  it("省略 transport 且同时给 command 和 url（或都不给）报错", () => {
    expect(parseMcpFromJsonc(`{ "mcp": { "servers": { "s": { "command": "x", "url": "https://x" } } } }`).errors).toBeGreaterThan(0);
    expect(parseMcpFromJsonc(`{ "mcp": { "servers": { "s": { "enabled": true } } } }`).errors).toBeGreaterThan(0);
  });

  it("runtime 阈值接受 -1/0/正整数，拒绝负数/小数", () => {
    const ok = parseMcpFromJsonc(`{ "mcp": { "servers": {}, "runtime": { "deferThreshold": -1, "deferToolCountCap": 30 } } }`);
    expect(ok.errors).toBe(0);
    expect(ok.mcp?.runtime).toEqual({ deferThreshold: -1, deferToolCountCap: 30 });
    expect(parseMcpFromJsonc(`{ "mcp": { "servers": {}, "runtime": { "deferThreshold": -2 } } }`).errors).toBeGreaterThan(0);
    expect(parseMcpFromJsonc(`{ "mcp": { "servers": {}, "runtime": { "deferToolCountCap": 1.5 } } }`).errors).toBeGreaterThan(0);
    // deferToolCountCap=0 非法（要么正数要么 -1）。
    expect(parseMcpFromJsonc(`{ "mcp": { "servers": {}, "runtime": { "deferToolCountCap": 0 } } }`).errors).toBeGreaterThan(0);
  });

  it("http oauth 子对象字段校验", () => {
    const { mcp, errors } = parseMcpFromJsonc(`{
      "mcp": { "servers": { "s": {
        "transport": "http", "url": "https://x",
        "oauth": { "clientId": "abc", "callbackPort": 1234, "authServerMetadataUrl": "https://x/.well-known" }
      } } }
    }`);
    expect(errors).toBe(0);
    const s = mcp!.servers.s;
    expect(s.transport).toBe("http");
    if (s.transport === "http") {
      expect(s.oauth).toEqual({ clientId: "abc", callbackPort: 1234, authServerMetadataUrl: "https://x/.well-known" });
    }
  });
});

describe("schema: loader 产出 resolved.mcp", () => {
  it("无 mcp 配置时返回空 servers + 默认 runtime", async () => {
    // loadConfig 需要真实文件系统；这里用临时目录隔离。
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "warpcode-mcp-"));
    const originalHome = process.env.HOME;
    const originalModel = process.env.WARPCODE_MODEL;
    process.env.HOME = dir; // 隔离全局 ~/.warpcode，避免读到本机真实配置。
    // 置空而非 delete：env.ts 的 dotenv 副作用只跳过"已定义"的变量，delete 后会被
    // 仓库根 .env 重新填回；空串在 applyEnvOverrides 里会被 trim 判空跳过。
    process.env.WARPCODE_MODEL = "";
    try {
      const { loadConfig } = await import("../src/config/loader.js");
      const config = loadConfig({ cwd: dir, quiet: true, authPath: join(dir, "auth.json") });
      expect(config.mcp.servers).toEqual({});
      expect(config.mcp.runtime).toEqual({ deferThreshold: 4000, deferToolCountCap: 25 });
    } finally {
      if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
      if (originalModel === undefined) delete process.env.WARPCODE_MODEL; else process.env.WARPCODE_MODEL = originalModel;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
