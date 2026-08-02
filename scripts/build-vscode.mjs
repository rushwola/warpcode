#!/usr/bin/env node
/**
 * Build script for the VSCode extension host.
 *
 * Bundles src/entrypoints/vscode/extension.ts → dist-vscode/extension.js
 * in CJS format (VSCode expects CommonJS), marking vscode as external.
 *
 * Usage:
 *   node scripts/build-vscode.mjs production   # one-shot build
 *   node scripts/build-vscode.mjs watch        # watch mode
 */
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const isWatch = process.argv[2] === "watch";

const options = {
  entryPoints: [path.join(root, "src/entrypoints/vscode/extension.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node18",
  outfile: path.join(root, "dist-vscode/extension.js"),
  external: ["vscode"],
  sourcemap: true,
  logLevel: "info",
  // ink/react are not used by extension host; mark them external too so we
  // don't pull them into the bundle.
  define: {
    "process.env.NODE_ENV": '"production"',
  },
};

if (isWatch) {
  const ctx = await build({ ...options, write: false });
  await ctx.watch();
  console.log("[build-vscode] watching...");
} else {
  await build(options);
  console.log("[build-vscode] build complete");
}
