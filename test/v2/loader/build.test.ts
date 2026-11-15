/**
 * esbuild 构建器：产物形状、缓存破坏（mtime 文件名）、hash 绑定产物、
 * type-only 内核导入被擦除（grep 产物兜底）、构建失败不吞。
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, utimesSync } from "node:fs";
import { join, basename } from "node:path";
import { buildPlugin } from "../../../src/v2/plugins/loader/build.js";
import {
  BROKEN_PLUGIN_FILES,
  OK_PLUGIN_FILES,
} from "../support/loader-harness.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";

const HASH_64 = /^[0-9a-f]{64}$/;

describe("v2 loader buildPlugin 打包", () => {
  it("合法插件：产出 .mjs 与 64 位 sha256，缓存目录自动创建", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const cacheDir = tmp.path("cache");
      expect(existsSync(cacheDir)).toBe(false);

      const artifact = await buildPlugin({
        name: "ok-plugin",
        entry: join(pluginDir, "index.ts"),
        cacheDir,
      });

      expect(existsSync(artifact.outfile)).toBe(true);
      expect(artifact.outfile.endsWith(".mjs")).toBe(true);
      expect(basename(artifact.outfile).startsWith("ok-plugin-")).toBe(true);
      expect(HASH_64.test(artifact.artifactHash)).toBe(true);
    } finally {
      tmp.cleanup();
    }
  });

  it("产物自包含：type-only 的 warpcode/kernel-types 被擦除，无任何内核运行时导入", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const artifact = await buildPlugin({
        name: "ok-plugin",
        entry: join(pluginDir, "index.ts"),
        cacheDir: tmp.path("cache"),
      });

      const code = readFileSync(artifact.outfile, "utf8");
      // stage §12.6 的 grep 断言：类型路径字符串不得出现在产物里。
      expect(code).not.toContain("warpcode/kernel-types");
      // 更实质的断言：不存在任何 warpcode 包说明符的运行时导入/require。
      // （不能裸查 "warpcode"——esbuild 会在产物头部注释源文件绝对路径，临时目录名里含该词。）
      expect(code).not.toMatch(/["']warpcode\//);
      expect(code).not.toMatch(/require\(["']warpcode/);
      // 插件逻辑仍在（setup 与穴道名被保留）。
      expect(code).toContain("before:mou");
      expect(code).toContain("setup");
    } finally {
      tmp.cleanup();
    }
  });

  it("同源重建：产物文件名与 hash 稳定（mtime 未变即缓存命中同一 URL）", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const opts = { name: "ok-plugin", entry: join(pluginDir, "index.ts"), cacheDir: tmp.path("cache") };

      const first = await buildPlugin(opts);
      const second = await buildPlugin(opts);

      expect(second.outfile).toBe(first.outfile);
      expect(second.artifactHash).toBe(first.artifactHash);
    } finally {
      tmp.cleanup();
    }
  });

  it("入口变更 + mtime 前进：新文件名破坏 ESM 缓存，hash 随产物变化，旧文件保留", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const entry = join(pluginDir, "index.ts");
      const opts = { name: "ok-plugin", entry, cacheDir: tmp.path("cache") };

      const first = await buildPlugin(opts);

      // 改写真实代码并显式把 mtime 拨到未来。注意：注释与未引用的顶层 const 都会被
      // esbuild 擦除/tree-shake，改 default-export 对象的属性才能保证产物字节变化。
      tmp.writePlugin("ok-plugin", {
        ...OK_PLUGIN_FILES,
        "index.ts": OK_PLUGIN_FILES["index.ts"].replace(
          'name: "ok-plugin",',
          'name: "ok-plugin",\n  rebuildMarker: "v2",',
        ),
      });
      const future = new Date(Date.now() + 5_000);
      utimesSync(entry, future, future);

      const second = await buildPlugin(opts);
      expect(second.outfile).not.toBe(first.outfile);
      expect(second.artifactHash).not.toBe(first.artifactHash);
      // 旧缓存不主动 GC（α2 明文边界），两个文件并存。
      expect(existsSync(first.outfile)).toBe(true);
      expect(existsSync(second.outfile)).toBe(true);
    } finally {
      tmp.cleanup();
    }
  });

  it("语法错误：esbuild 失败以 rejection 透出（错误不吞，交 loader 投影 pluginLoadError）", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("broken-plugin", BROKEN_PLUGIN_FILES);
      await expect(
        buildPlugin({
          name: "broken-plugin",
          entry: join(pluginDir, "index.ts"),
          cacheDir: tmp.path("cache"),
        }),
      ).rejects.toThrow();
    } finally {
      tmp.cleanup();
    }
  });
});
