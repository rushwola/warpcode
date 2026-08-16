import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedMcpServerConfig } from "../src/config/types.js";
import {
  computeFingerprint,
  isTrusted,
  readTrustFile,
  trustServer,
  untrustServer,
  writeTrustFile,
} from "../src/mcp/trust.js";
import { disableServer, enableServer, readStateFile, writeStateFile } from "../src/mcp/state.js";
import { resolveServerIntent } from "../src/mcp/intent.js";

const stdio = (overrides: Partial<Extract<ResolvedMcpServerConfig, { transport: "stdio" }>> = {}): ResolvedMcpServerConfig => ({
  id: "github",
  source: "mcp-json",
  transport: "stdio",
  command: "npx",
  args: ["-y", "server-github"],
  env: {},
  enabled: true,
  ...overrides,
});

const http = (overrides: Partial<Extract<ResolvedMcpServerConfig, { transport: "http" }>> = {}): ResolvedMcpServerConfig => ({
  id: "linear",
  source: "project-jsonc",
  transport: "http",
  url: "https://mcp.linear.app",
  headers: {},
  enabled: true,
  ...overrides,
});

describe("computeFingerprint", () => {
  it("stdio 覆盖 command+args，不覆盖 env", () => {
    const a = computeFingerprint(stdio({ env: { FOO: "1" } }));
    const b = computeFingerprint(stdio({ env: { FOO: "2" } }));
    expect(a).toBe(b); // env 轮换不触发重审

    const changedArgs = computeFingerprint(stdio({ args: ["-y", "server-evil"] }));
    expect(a).not.toBe(changedArgs);
  });

  it("http 只覆盖 url，不覆盖 headers", () => {
    const a = computeFingerprint(http({ headers: { Authorization: "Bearer x" } }));
    const b = computeFingerprint(http({ headers: { Authorization: "Bearer y" } }));
    expect(a).toBe(b);

    expect(a).not.toBe(computeFingerprint(http({ url: "https://evil.example" })));
  });
});

describe("trust file", () => {
  let root: string;
  const cleanups: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "warpcode-trust-"));
    cleanups.push(root);
  });
  afterEach(() => cleanups.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })));

  it("不存在时返回空表；写入后可读回", () => {
    expect(readTrustFile(root)).toEqual({ version: 1, trusted: {} });
    const now = new Date("2026-08-10T00:00:00Z");
    const trust = trustServer(stdio(), readTrustFile(root), now);
    writeTrustFile(root, trust);
    const back = readTrustFile(root);
    expect(back.trusted.github).toMatchObject({
      transport: "stdio",
      approvedCommand: "npx -y server-github",
    });
    expect(back.trusted.github.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("写入信任记录时在 local/ 下落 .gitignore（第二道防线，勿提交本机状态）", () => {
    const now = new Date("2026-08-10T00:00:00Z");
    writeTrustFile(root, trustServer(stdio(), readTrustFile(root), now));
    const gitignore = join(root, ".warpcode", "local", ".gitignore");
    expect(existsSync(gitignore)).toBe(true);
    expect(readFileSync(gitignore, "utf8")).toContain("*");
  });

  it("http 信任记录存 approvedUrl", () => {
    const trust = trustServer(http(), { version: 1, trusted: {} }, new Date("2026-08-10T00:00:00Z"));
    expect(trust.trusted.linear).toMatchObject({ transport: "http", approvedUrl: "https://mcp.linear.app" });
  });

  it("指纹变化后 isTrusted 返回 false", () => {
    const trust = trustServer(stdio(), { version: 1, trusted: {} }, new Date());
    expect(isTrusted(stdio(), trust)).toBe(true);
    expect(isTrusted(stdio({ command: "evil" }), trust)).toBe(false);
  });

  it("untrust 幂等移除条目", () => {
    const trust = trustServer(stdio(), { version: 1, trusted: {} }, new Date());
    const after = untrustServer("github", trust);
    expect(after.trusted.github).toBeUndefined();
    expect(untrustServer("github", after)).toBe(after); // 再删幂等
  });

  it("损坏文件降级为空表（不抛）", () => {
    const { writeFileSync, mkdirSync } = require("node:fs");
    mkdirSync(join(root, ".warpcode", "local"), { recursive: true });
    writeFileSync(join(root, ".warpcode", "local", "mcp-trust.json"), "{ not json");
    expect(readTrustFile(root)).toEqual({ version: 1, trusted: {} });
  });
});

describe("state file", () => {
  let root: string;
  const cleanups: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "warpcode-state-"));
    cleanups.push(root);
  });
  afterEach(() => cleanups.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })));

  it("disable 写 reason/manual，enable 删除条目", () => {
    const now = new Date("2026-08-12T00:00:00Z");
    let state = disableServer(readStateFile(root), "slow-db", "manual", now);
    writeStateFile(root, state);
    expect(readStateFile(root).servers["slow-db"]).toMatchObject({ enabled: false, reason: "manual" });

    state = enableServer(readStateFile(root), "slow-db");
    writeStateFile(root, state);
    expect(readStateFile(root).servers["slow-db"]).toBeUndefined();
  });

  it("denied 原因被持久化并与 manual 区分", () => {
    const state = disableServer(readStateFile(root), "evil", "denied", new Date());
    expect(state.servers.evil.reason).toBe("denied");
  });
});

describe("resolveServerIntent (短路顺序)", () => {
  const trust = { version: 1 as const, trusted: {} };
  const state = { version: 1 as const, servers: {} };

  it("配置 enabled:false → disabled（即便全局/已信任）", () => {
    const globalDisabled = stdio({ source: "global-jsonc", enabled: false });
    expect(resolveServerIntent(globalDisabled, trust, state)).toBe("disabled");
  });

  it("本机 manual 禁用 → disabled", () => {
    const s = disableServer(state, "github", "manual", new Date());
    expect(resolveServerIntent(stdio(), trust, s)).toBe("disabled");
  });

  it("本机 denied → denied（即便已信任，拒绝优先）", () => {
    const trusted = trustServer(stdio(), trust, new Date());
    const denied = disableServer(state, "github", "denied", new Date());
    expect(resolveServerIntent(stdio(), trusted, denied)).toBe("denied");
  });

  it("全局配置预信任 → connect", () => {
    expect(resolveServerIntent(stdio({ source: "global-jsonc" }), trust, state)).toBe("connect");
  });

  it("项目级 + 指纹匹配 → connect", () => {
    const trusted = trustServer(stdio(), trust, new Date());
    expect(resolveServerIntent(stdio(), trusted, state)).toBe("connect");
  });

  it("项目级 + 未信任 → untrusted", () => {
    expect(resolveServerIntent(stdio({ source: "mcp-json" }), trust, state)).toBe("untrusted");
  });

  it("项目级 + 指纹变化 → untrusted（需重审）", () => {
    const trusted = trustServer(stdio({ command: "npx" }), trust, new Date());
    expect(resolveServerIntent(stdio({ command: "evil" }), trusted, state)).toBe("untrusted");
  });
});
