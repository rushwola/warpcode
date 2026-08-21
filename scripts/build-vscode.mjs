#!/usr/bin/env node
/**
 * Build scripts for the VSCode extension:
 *   1. esbuild bundles extension host (CJS) -> dist-vscode/extension.js
 *   2. esbuild bundles webview Preact app (IIFE) -> dist-vscode/webview.js
 *   3. (v1.2.1) copy @vscode/ripgrep binary to dist-vscode/bin/rg so the
 *      extension works under `vsce package --no-dependencies` (no node_modules).
 *
 * Usage:
 *   node scripts/build-vscode.mjs production
 *   node scripts/build-vscode.mjs watch
 */
import esbuild from "esbuild";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const isWatch = process.argv[2] === "watch";

const outDir = path.join(root, "vscode", "dist");

const hostOptions = {
  entryPoints: [path.join(root, "src/entrypoints/vscode/extension.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node18",
  outfile: path.join(outDir, "extension.js"),
  // v1.2.1：@vscode/ripgrep 是 native binding 包，不能由 esbuild 打入 bundle。
  // 平台二进制走 optionalDependencies 分流，require 时只解析路径。
  // 注意：bundle 阶段必须标 external，否则 esbuild 会尝试解析 .node 文件导致失败。
  external: [
    "vscode",
    "@vscode/ripgrep",
    "@vscode/ripgrep-darwin-arm64",
    "@vscode/ripgrep-darwin-x64",
    "@vscode/ripgrep-linux-arm64",
    "@vscode/ripgrep-linux-x64",
    "@vscode/ripgrep-win32-arm64",
    "@vscode/ripgrep-win32-x64",
  ],
  sourcemap: true,
  logLevel: "info",
  // v0.21：jsonc-parser 的 UMD 入口会在扩展宿主里探测到 VSCode 自带的 AMD
  // define，把自身注册成 AMD 模块并用 require("./impl/format") 等相对路径交
  // 给宿主 loader，导致 "Cannot find module './impl/format'"。优先走 ESM 入口
  //（静态 import），esbuild 会把所有 impl/* 子模块内联进 bundle。
  mainFields: ["module", "main"],
};

const webviewOptions = {
  entryPoints: [path.join(root, "src/entrypoints/vscode/webview/main.tsx")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  outfile: path.join(outDir, "webview.js"),
  sourcemap: true,
  logLevel: "info",
  define: {
    "process.env.NODE_ENV": isWatch ? '"development"' : '"production"',
  },
};

/**
 * v1.2.1：把 @vscode/ripgrep 的平台 binary 复制到 vscode/dist/bin/rg，
 * 供 vsix 打包后扩展在没有 node_modules 的环境里也能用 rg。
 *
 * 定位策略：找 node_modules/@vscode/ripgrep-*-{arch}/bin/rg 或 rg.exe（Windows）。
 * 找不到时静默跳过（CI 上可选平台 not installed）—— picker 仍会回退到 ripgrep path 上的 rg 或 js-stream。
 */
function copyRipgrepBinary() {
  const binDir = path.join(outDir, "bin");
  const candidates = [
    "node_modules/@vscode/ripgrep-darwin-arm64/bin/rg",
    "node_modules/@vscode/ripgrep-darwin-x64/bin/rg",
    "node_modules/@vscode/ripgrep-linux-arm64/bin/rg",
    "node_modules/@vscode/ripgrep-linux-x64/bin/rg",
    "node_modules/@vscode/ripgrep-win32-arm64/bin/rg.exe",
    "node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe",
  ];
  for (const rel of candidates) {
    const src = path.join(root, rel);
    if (existsSync(src)) {
      mkdirSync(binDir, { recursive: true });
      const targetName = rel.endsWith(".exe") ? "rg.exe" : "rg";
      const dest = path.join(binDir, targetName);
      copyFileSync(src, dest);
      console.log(`[build-vscode] copied ripgrep: ${rel} -> bin/${targetName}`);
      return;
    }
  }
  // 找不到不等于失败——开发环境可能没装 platform 包。
  console.log("[build-vscode] no @vscode/ripgrep-{platform} binary found (skipped)");
}

if (isWatch) {
  const [hostCtx, webviewCtx] = await Promise.all([
    esbuild.context(hostOptions),
    esbuild.context(webviewOptions),
  ]);
  await Promise.all([hostCtx.watch(), webviewCtx.watch()]);
  console.log("[build-vscode] watching host + webview...");
} else {
  await Promise.all([esbuild.build(hostOptions), esbuild.build(webviewOptions)]);
  copyRipgrepBinary();
  console.log("[build-vscode] build complete");
}
