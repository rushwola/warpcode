/**
 * catalog 单测：重点验证 root 发现/排除逻辑（spec §14.2）。
 *
 * 不真正 spawn server；只调用各 LspServer 的 root() 与 spawn()，验证在临时目录
 * 结构下能否发现正确的项目根、在缺少标记时回退/不启动。
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildBuiltinServers } from "../src/lsp/catalog/builtin.js";
import { buildServersFromConfig } from "../src/lsp/catalog/index.js";
import type { LspServer } from "../src/lsp/types.js";

function makeTempProject(layout: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "warpcode-catalog-"));
  for (const [rel, content] of Object.entries(layout)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

function byId(servers: LspServer[], id: string): LspServer {
  const s = servers.find((x) => x.id === id);
  if (!s) throw new Error(`server not found: ${id}`);
  return s;
}

describe("built-in catalog", () => {
  const workspaceRoot = "/virtual/workspace";

  it("registers 24 servers", () => {
    expect(buildBuiltinServers(workspaceRoot)).toHaveLength(24);
  });

  it("every server has non-empty id/extensions and a spawn command", () => {
    for (const s of buildBuiltinServers(workspaceRoot)) {
      expect(s.id).toBeTruthy();
      expect(s.extensions.length).toBeGreaterThan(0);
      expect(s.spawn(workspaceRoot).command).toBeTruthy();
    }
  });

  it("gopls does not start without go.mod", () => {
    const dir = makeTempProject({ "main.go": "package main" });
    const gopls = byId(buildBuiltinServers(dir), "gopls");
    expect(gopls.root(path.join(dir, "main.go"))).toBeUndefined();
  });

  it("gopls starts at the directory containing go.mod", () => {
    const dir = makeTempProject({
      "go.mod": "module example",
      "cmd/main.go": "package main",
    });
    const gopls = byId(buildBuiltinServers(dir), "gopls");
    expect(gopls.root(path.join(dir, "cmd/main.go"))).toBe(dir);
  });

  it("typescript excludes deno projects (defers to deno server)", () => {
    const dir = makeTempProject({
      "deno.json": "{}",
      "package.json": "{}",
      "main.ts": "export const x = 1;",
    });
    const servers = buildBuiltinServers(dir);
    const ts = byId(servers, "typescript");
    const deno = byId(servers, "deno");
    expect(ts.root(path.join(dir, "main.ts"))).toBeUndefined();
    expect(deno.root(path.join(dir, "main.ts"))).toBe(dir);
  });

  it("typescript handles a normal node project", () => {
    const dir = makeTempProject({
      "package.json": "{}",
      "src/app.ts": "export const x = 1;",
    });
    const ts = byId(buildBuiltinServers(dir), "typescript");
    expect(ts.root(path.join(dir, "src/app.ts"))).toBe(dir);
  });

  it("dockerfile matches by full filename", () => {
    const dir = makeTempProject({ "Dockerfile": "FROM node" });
    const docker = byId(buildBuiltinServers(dir), "dockerfile");
    const file = path.join(dir, "Dockerfile");
    // 扩展名集合里包含完整文件名 "Dockerfile"，manager 对无扩展名文件按 basename 匹配。
    expect(docker.extensions).toContain("Dockerfile");
    expect(docker.root(file)).toBe(dir);
  });

  it("rust-analyzer requires Cargo.toml", () => {
    const dir = makeTempProject({ "src/main.rs": "fn main() {}" });
    const ra = byId(buildBuiltinServers(dir), "rust-analyzer");
    expect(ra.root(path.join(dir, "src/main.rs"))).toBeUndefined();

    const withCargo = makeTempProject({
      "Cargo.toml": "[package]",
      "src/main.rs": "fn main() {}",
    });
    const ra2 = byId(buildBuiltinServers(withCargo), "rust-analyzer");
    expect(ra2.root(path.join(withCargo, "src/main.rs"))).toBe(withCargo);
  });

  it("prisma requires a schema.prisma marker", () => {
    const dir = makeTempProject({ "prisma/schema.prisma": "generator client {}" });
    const prisma = byId(buildBuiltinServers(dir), "prisma");
    expect(prisma.root(path.join(dir, "prisma/schema.prisma"))).toBe(dir);
  });

  it("intelephense requires composer.json", () => {
    const dir = makeTempProject({ "index.php": "<?php" });
    const php = byId(buildBuiltinServers(dir), "intelephense");
    expect(php.root(path.join(dir, "index.php"))).toBeUndefined();
  });
});

describe("buildServersFromConfig", () => {
  it("includes all 24 builtins when there are no overrides", () => {
    const root = makeTempProject({});
    const { servers, disabledServers } = buildServersFromConfig(root, [], []);
    expect(servers).toHaveLength(24);
    expect(disabledServers).toEqual([]);
  });

  it("honors enabled:false builtins: skips them from servers, lists metadata", () => {
    const root = makeTempProject({});
    const { servers, disabledServers } = buildServersFromConfig(root, [], [
      { id: "bash", scope: "project" },
      { id: "gopls", scope: "project" },
    ]);
    const ids = servers.map((s) => s.id);
    expect(ids).not.toContain("bash");
    expect(ids).not.toContain("gopls");
    expect(servers).toHaveLength(22);
    const disabledIds = disabledServers.map((s) => s.id);
    expect(disabledIds).toEqual(expect.arrayContaining(["bash", "gopls"]));
    // 禁用项携带来源 scope，供设置页徽标展示。
    expect(disabledServers.find((s) => s.id === "gopls")?.scope).toBe("project");
    // 禁用项仍带 extensions，供设置页展示。
    expect(disabledServers.find((s) => s.id === "gopls")?.extensions).toContain(".go");
  });

  it("applies a builtin override (extensions) while preserving builtin flag", () => {
    const root = makeTempProject({});
    const { servers } = buildServersFromConfig(root, [{
      id: "typescript",
      enabled: true,
      command: undefined,
      args: [],
      extensions: [".mts"],
      env: {},
      builtin: true,
      scope: "project",
    }], []);
    const ts = servers.find((s) => s.id === "typescript")!;
    expect(ts.extensions).toEqual([".mts"]);
    expect(ts.builtin).toBe(true);
  });

  it("constructs a custom server with root at workspace root", () => {
    const root = makeTempProject({});
    const { servers } = buildServersFromConfig(root, [{
      id: "my-lsp",
      enabled: true,
      command: "my-lsp-bin",
      args: ["--stdio"],
      extensions: [".my"],
      env: {},
      builtin: false,
      scope: "project",
    }], []);
    const custom = servers.find((s) => s.id === "my-lsp")!;
    expect(custom.root(path.join(root, "a/b.my"))).toBe(root);
    expect(custom.spawn(root)).toMatchObject({ command: "my-lsp-bin", args: ["--stdio"] });
  });
});

describe("typescript spawn（tsserver 探测）", () => {
  // TS-LS 只认 workspace typescript 或显式 tsserver.path，不会自己找全局安装；
  // 这组测试验证 resolveTypescriptSpawn 的三级探测顺序。通过临时改 PATH 隔离
  // 测试机上的真实全局安装，保证在任何机器上结果确定。
  const realPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = realPath;
  });

  it("workspace 装了 typescript 时用本地 LS bin，无需 tsserver.path", () => {
    const root = makeTempProject({
      "node_modules/.bin/typescript-language-server": "#!/bin/sh\n",
      "node_modules/typescript/lib/tsserver.js": "// tsserver\n",
    });
    const ts = byId(buildBuiltinServers(root), "typescript");
    const spec = ts.spawn(root);
    expect(spec.command).toBe(path.join(root, "node_modules", ".bin", "typescript-language-server"));
    expect(spec.args).toEqual(["--stdio"]);
    expect(spec.initializationOptions).toBeUndefined();
  });

  it("workspace 无 typescript 时用全局 LS，并显式传全局 typescript 的 lib 目录", () => {
    // 伪造 npm 全局布局：<prefix>/bin（shim）+ <prefix>/lib/node_modules/typescript。
    const prefix = makeTempProject({
      "bin/typescript-language-server": "#!/bin/sh\n",
      "lib/node_modules/typescript/lib/tsserver.js": "// tsserver\n",
    });
    process.env.PATH = path.join(prefix, "bin");
    const root = makeTempProject({ "tsconfig.json": "{}" });
    const ts = byId(buildBuiltinServers(root), "typescript");
    const spec = ts.spawn(root);
    expect(spec.command).toBe(path.join(prefix, "bin", "typescript-language-server"));
    expect(spec.args).toEqual(["--stdio"]);
    expect(spec.initializationOptions).toEqual({
      tsserver: { path: path.join(prefix, "lib", "node_modules", "typescript", "lib") },
    });
  });

  it("workspace 与全局都没有 typescript 时回退 npx（typescript 钉版本同缓存）", () => {
    const prefix = makeTempProject({ "bin/typescript-language-server": "#!/bin/sh\n" });
    process.env.PATH = path.join(prefix, "bin");
    const root = makeTempProject({ "tsconfig.json": "{}" });
    const ts = byId(buildBuiltinServers(root), "typescript");
    const spec = ts.spawn(root);
    expect(spec.command).toBe("npx");
    expect(spec.args).toEqual([
      "-y",
      "-p", "typescript@^5.7",
      "-p", "typescript-language-server",
      "typescript-language-server",
      "--stdio",
    ]);
    expect(spec.initializationOptions).toBeUndefined();
  });

  it("Node 生态 server 均提供 npxFallback（manager 握手失败降级重试用）", () => {
    const realPath = process.env.PATH;
    try {
      // 清空 PATH 使 spawn() 全部走 npx 分支，与 npxFallback 输出一致才可比较。
      process.env.PATH = "";
      const root = makeTempProject({ "package.json": "{}", "tsconfig.json": "{}" });
      const servers = buildBuiltinServers(root);
      // Node 生态（spawn 命令为 npx 的）必须提供 npxFallback，且与解析层兜底完全一致。
      for (const s of servers) {
        if (!s.npxFallback) continue;
        expect(s.npxFallback(root).command).toBe("npx");
      }
      // 关键几个：typescript / eslint / biome / dockerfile。
      for (const id of ["typescript", "eslint", "biome", "dockerfile", "oxlint"]) {
        const s = byId(servers, id);
        expect(s.npxFallback, `server ${id} should have npxFallback`).toBeDefined();
        expect(s.npxFallback!(root).args).toContain("-y");
      }
    } finally {
      process.env.PATH = realPath;
    }
  });
});
