#!/usr/bin/env node
/**
 * 架构边界检查。
 *
 * 规则一（v1 入口层，历史规则）：src/entrypoints/ 下的代码（cli/tui/vscode/shared）
 * 只允许 import：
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
 * 规则二（v2 经络内核，v2.0-α1 起）：
 *   - src/v2/kernel/ 不得 import src/ 下任何 v1 模块（内核零业务依赖）；
 *   - v1 代码暂不得 import src/v2/（α2 起由 base 插件单向引用）。
 *
 * 规则三（v2 非内核白名单，v2.0-α2 起）：
 *   - src/v2/ 下除 kernel/ 外的模块（contract/plugins/runtime）允许引用 v1，
 *     但仅限叶子模块白名单（llm/、workspace/、shell/、config/auth/）；
 *   - v2 内部互引放行；新增白名单准入需改本脚本（显式评审，不敞开 import v1）。
 *
 * 规则四（repl-v2 入口收紧，v2.0-α2 起）：
 *   - src/entrypoints/repl-v2/ 只能 import src/v2/runtime/ 的 barrel 与本包同级模块
 *     （如 render.js），与 v1 入口同型；v2/contract、v2/kernel 等内部目录一律不可见。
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
const srcDir = join(root, "src");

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

/**
 * v2 前缀分派规则。relFile 是相对 src 的导入方路径（如 v2/kernel/kernel.ts），
 * target 是相对 src 的被导入路径（如 runtime/index.js）。
 * 返回字符串即违规消息，返回 null 即放行。
 */
// 规则三白名单：v2 非内核模块允许引用的 v1 叶子模块（相对 src 的目录前缀）。
// 只放无工具/配置系统耦合的叶子能力；config 只开放 auth/ 子树，不放开整套配置系统。
const V2_V1_LEAF_WHITELIST = ["llm/", "workspace/", "shell/", "config/auth/"];

const V2_RULES = [
  {
    // v2 内核零业务依赖：只允许引用 v2/ 内部模块。
    match: (relFile) => relFile.startsWith("v2/kernel/"),
    check: (target) =>
      target.startsWith("v2/")
        ? null
        : `v2 内核零业务依赖：不得 import v1 模块 "${target}"`,
  },
  {
    // 规则三：v2 非内核模块（contract/plugins/runtime）引用 v1 时，必须命中叶子白名单。
    match: (relFile) => relFile.startsWith("v2/") && !relFile.startsWith("v2/kernel/"),
    check: (target) => {
      if (target.startsWith("v2/")) return null; // v2 内部互引放行
      if (V2_V1_LEAF_WHITELIST.some((prefix) => target.startsWith(prefix))) return null;
      return `v2 非内核模块只允许 import v1 叶子白名单 ${JSON.stringify(
        V2_V1_LEAF_WHITELIST,
      )}，命中越界模块 "${target}"`;
    },
  },
  {
    // v1 代码暂不得引用 v2；repl-v2 入口交由规则四单独管辖，故在此排除。
    match: (relFile) =>
      !relFile.startsWith("v2/") && !relFile.startsWith("entrypoints/repl-v2/"),
    check: (target) =>
      target.startsWith("v2/")
        ? `v1 代码不得 import v2 内核 "${target}"（α2 起由 base 插件单向引用）`
        : null,
  },
  {
    // 规则四：repl-v2 入口只能依赖 v2/runtime barrel 与包内同级模块
    //（node 内置与裸包在更上层已天然跳过；render.js 等包内拆分不算越界）。
    match: (relFile) => relFile.startsWith("entrypoints/repl-v2/"),
    check: (target) =>
      target.startsWith("v2/runtime/") || target.startsWith("entrypoints/repl-v2/")
        ? null
        : `repl-v2 入口只能 import v2/runtime/ barrel 或包内同级模块，命中越界模块 "${target}"`,
  },
];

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
  const relFile = relative(srcDir, file);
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
  const target = relative(srcDir, abs);

  // 不在 src 下（比如导入了别的东西），跳过
  if (target.startsWith("..")) return;

  // 规则二：v2 相关的前缀分派。命中违规即结束判定；放行（null）则继续走 legacy 规则。
  for (const rule of V2_RULES) {
    if (!rule.match(relFile)) continue;
    const message = rule.check(target);
    if (message) {
      violations.push(`${relFile}: ${message}（import "${spec}"）`);
      return;
    }
  }

  // 规则一：v1 入口层历史规则。repl-v2 已由规则四完整管辖，不再走 legacy 判定。
  if (relFile.startsWith("entrypoints/") && !relFile.startsWith("entrypoints/repl-v2/")) {
    checkEntrypointImport(relFile, target, spec);
  }
}

function checkEntrypointImport(relFile, target, spec) {
  const [first, second] = target.split("/");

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

walk(srcDir);

if (violations.length > 0) {
  console.error(`\n✗ Architecture boundary check failed: ${violations.length} violation(s)\n`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  console.error("");
  process.exit(1);
}

console.log("✓ Architecture boundary check passed");
