#!/usr/bin/env node
/**
 * Build scripts for the VSCode extension:
 *   1. esbuild bundles extension host (CJS) -> dist-vscode/extension.js
 *   2. esbuild bundles webview Preact app (IIFE) -> dist-vscode/webview.js
 *
 * Usage:
 *   node scripts/build-vscode.mjs production
 *   node scripts/build-vscode.mjs watch
 */
import esbuild from "esbuild";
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
  external: ["vscode"],
  sourcemap: true,
  logLevel: "info",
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

if (isWatch) {
  const [hostCtx, webviewCtx] = await Promise.all([
    esbuild.context(hostOptions),
    esbuild.context(webviewOptions),
  ]);
  await Promise.all([hostCtx.watch(), webviewCtx.watch()]);
  console.log("[build-vscode] watching host + webview...");
} else {
  await Promise.all([esbuild.build(hostOptions), esbuild.build(webviewOptions)]);
  console.log("[build-vscode] build complete");
}
