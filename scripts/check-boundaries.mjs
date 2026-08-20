#!/usr/bin/env node
/**
 * 入口层架构边界检查。
 *
 * 规则：src/entrypoints/ 下的代码（cli/tui/vscode/shared）只允许 import：
 *   - src/runtime/        （harness 契约层，必须用 barrel index.js 或 types.js）
 *   - src/entrypoints/shared/ 或同层其他入口的公开模块
 *   - src/utils/          （纯工具函数）
 *   - node 内置模块和外部 npm 包
 *
 * 禁止直接 import 内核模块：
 *   agent、session、persistence、llm、tools、permissions、memory、
 *   working-memory、prompt、shell、web、workspace、config
 *
 * 同时禁止绕过 runtime barrel 直接 import runtime/ 下的内部文件
 * （agent-runtime.js、bootstrap.js、typed-emitter.js 等），
 * 必须从 runtime/index.js 或 runtime/types.js 导入。
 *
 * 发现违规则退出码 1，用于 typecheck / CI 拦截回归。
 *
 * Usage: node scripts/check-boundaries.mjs
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const entrypointsDir = join(root, "src", "entrypoints");

// 禁止直接引用的内核模块目录名
const FORBIDDEN_CORE = [
  "agent",
  "session",
  "persistence",
  "llm",
  "tools",
  "permissions",
  "memory",
  "working-memory",
  "prompt",
  "shell",
  "web",
  "workspace",
  "config",
  "hooks",
  "mcp",
  "lsp",
  "project-index",
];

// 允许直接 import 的 runtime 子文件（barrel）
const ALLOWED_RUNTIME_FILES = new Set(["index.js", "types.js"]);

// 匹配 import ... from "..." 和 import("...") 以及 export ... from "..."
const IMPORT_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g;

const violations = [];

function walk(dir) {
  const entries = readdirSync(dir);
  for (const entry of entries) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      // 跳过 node_modules 和 dist
      if (entry === "node_modules" || entry === "dist" || entry === "dist-vscode") continue;
      walk(full);
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith(".d.ts")) {
      checkFile(full);
    }
  }
}

function checkFile(file) {
  const source = readFileSync(file, "utf8");
  const relFile = relative(root, file);
  let match;
  IMPORT_RE.lastIndex = 0;
  while ((match = IMPORT_RE.exec(source)) !== null) {
    const spec = match[1];
    checkImport(file, relFile, spec);
  }
}

function checkImport(file, relFile, spec) {
  // 只检查相对路径 import（node 内置和 npm 包不检查）
  if (!spec.startsWith(".")) return;

  // 把相对路径解析成绝对路径，再转成相对于 src 的路径
  const abs = resolve(dirname(file), spec);
  const relToSrc = relative(join(root, "src"), abs);

  // 不在 src 下（比如导入了别的东西），跳过
  if (relToSrc.startsWith("..")) return;

  const [first, second] = relToSrc.split("/");

  // 允许：src/utils/
  if (first === "utils") return;

  // 允许：src/entrypoints/ 内部互相引用
  if (first === "entrypoints") return;

  // 处理 src/runtime/ 引用
  if (first === "runtime") {
    // runtime/index.js 和 runtime/types.js 允许
    // runtime 下的其他内部文件（agent-runtime.js、bootstrap.js、sessions.js 等）禁止直接引用，
    // 统一从 index.js barrel 导入
    if (!second || ALLOWED_RUNTIME_FILES.has(second)) return;
    violations.push(
      `${relFile}: 绕过 runtime barrel 直接引用内部模块 "${spec}"，请改从 "runtime/index.js" 或 "runtime/types.js" 导入`,
    );
    return;
  }

  // 禁止引用内核模块
  if (FORBIDDEN_CORE.includes(first)) {
    violations.push(
      `${relFile}: 入口层不允许直接引用内核模块 "${spec}"（src/${first}/），请通过 src/runtime/ 公共 API 访问`,
    );
  }
}

walk(entrypointsDir);

if (violations.length > 0) {
  console.error(`\n✗ Architecture boundary check failed: ${violations.length} violation(s)\n`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  console.error("");
  process.exit(1);
}

console.log("✓ Architecture boundary check passed");
