/**
 * 内置 LSP server catalog（24 个，spec §8.2）。
 *
 * 每个条目实现 LspServer：扩展名用于路由，root(file) 做项目根发现，spawn(root)
 * 给出启动命令。命令不在此处校验是否存在（由 wait-for-server 的二进制探测负责），
 * 找不到时 manager 返回 installHint 引导用户安装。v1.1 不做自动下载/安装。
 *
 * 分两组：
 *   - 语义/类型 server（14）：提供 hover/definition/引用等，多为 push 诊断；
 *   - lint/额外语言 server（10）：主要提供 pull 诊断，是双诊断通道的主要受益者。
 *
 * 命令约定：
 *   - Node 生态用"本地优先、npx 兜底"（resolveBinOrNpx）：先找项目 node_modules/.bin
 *     和全局 PATH 上已装的可执行文件，找到了直接离线跑；都没有才用 npx 联网拉取（国内
 *     网络慢/易失败，故 npx 只作兜底）；
 *   - 其余用系统 PATH 中的二进制名（gopls/rust-analyzer 等系统级 server）。
 */
import path from "node:path";
import { existsSync } from "node:fs";

import type { LspServer, LspSpawnSpec } from "../types.js";
import { nearestRoot, strictNearestRoot } from "./root.js";
import { buildNpxCommand, findGlobalBin, findGlobalPackageDir, findLocalBin, resolveBinOrNpx, type ResolveBinOptions } from "./resolve-bin.js";

/**
 * 构造内置 server 列表。
 *
 * workspaceRoot 作为找不到项目标记时的回退根（nearestRoot），保证在松散目录里也能启动。
 */
export function buildBuiltinServers(workspaceRoot: string): LspServer[] {
  // builtin: true 让 UI 区分内置 catalog server 与用户自定义 server（设置页勾选/标记用）。
  return [
    // ── 语义/类型 server（14） ──
    typescript(workspaceRoot),
    gopls(),
    pyright(workspaceRoot),
    rustAnalyzer(),
    clangd(workspaceRoot),
    lua(workspaceRoot),
    zls(),
    rubyLsp(),
    elixirLs(),
    sourcekit(workspaceRoot),
    svelte(workspaceRoot),
    vue(workspaceRoot),
    bashServer(workspaceRoot),
    yaml(workspaceRoot),
    // ── lint / 额外语言 server（10） ──
    eslint(workspaceRoot),
    oxlint(workspaceRoot),
    biome(workspaceRoot),
    deno(),
    astro(workspaceRoot),
    prisma(),
    terraform(),
    dockerfile(workspaceRoot),
    intelephense(),
    dart(),
  ].map((s) => ({ ...s, builtin: true }));
}

// ───────────────────────── 语义/类型 server ─────────────────────────

/** TypeScript / JavaScript：typescript-language-server（底层 tsserver）。 */
function typescript(workspaceRoot: string): LspServer {
  return {
    id: "typescript",
    name: "TypeScript",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
    root: (file) =>
      // 排除 Deno 项目：存在 deno.json 时交给 deno server，typescript 不接管。
      nearestRoot(
        file,
        ["tsconfig.json", "jsconfig.json", "package.json", "package-lock.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock"],
        workspaceRoot,
        ["deno.json", "deno.jsonc"],
      ),
    // TS-LS 的坑：它只会自动使用 workspace 里安装的 typescript（或 initializationOptions
    // 里显式给的 tsserver.path），不会自己去找全局安装。因此"全局 LS + workspace 没装
    // typescript"的组合会在 initialize 时直接失败退出（"Could not find a valid TypeScript
    // installation"）。这里在通用"本地优先、npx 兜底"之上叠加 tsserver 探测，
    // 见 resolveTypescriptSpawn。
    spawn: (root) => resolveTypescriptSpawn(workspaceRoot, root),
    npxFallback: (root) => resolveTypescriptSpawn(workspaceRoot, root, true),
    installHint: "Install with: npm i -g typescript@^5 typescript-language-server",
  };
}

/**
 * TypeScript server 的专用解析（resolveBinOrNpx 的变体，多了 tsserver 探测）：
 *
 *   1. workspace 装了 typescript（node_modules/typescript/lib/tsserver.js 存在）->
 *      本地/全局 LS 都能用，LS 自行解析 workspace 版本，无需 initOptions；
 *   2. workspace 没装 -> 在全局 LS bin 旁按 npm 全局布局找全局 typescript，找到就
 *      显式传 tsserver.path（指向含 tsserver.js 的 lib 目录），全局 LS 照样离线可用；
 *   3. 两处都没有 typescript -> 本地/全局 LS 都必然 initialize 失败，直接 npx 兜底。
 *      npx 把 typescript@^5.7（钉 5.x，TS 7 起不再发布 lib/tsserver.js）与 LS 装进
 *      同一个缓存，tsserver 一定可解析。
 */
function resolveTypescriptSpawn(workspaceRoot: string, projectRoot: string, npxOnly = false): LspSpawnSpec {
  const args = ["--stdio"];
  // npx 兜底命令：本地/全局探测都拿不到可用 tsserver 时使用；manager 握手失败后的
  // 降级重试（npxOnly=true）也用它。
  const npxSpec: LspSpawnSpec = {
    command: "npx",
    args: ["-y", "-p", "typescript@^5.7", "-p", "typescript-language-server", "typescript-language-server", ...args],
  };
  if (npxOnly) return npxSpec;

  // root() 已保证回退到 workspaceRoot（松散目录场景），这里防御性再兜一次。
  const root = projectRoot || workspaceRoot;
  const workspaceTsserver = path.join(root, "node_modules", "typescript", "lib", "tsserver.js");
  const local = findLocalBin(root, "typescript-language-server");
  const global = findGlobalBin("typescript-language-server");
  const chosen = local ?? global;

  if (chosen && existsSync(workspaceTsserver)) {
    return { command: chosen.path, args, shell: chosen.shell };
  }
  if (chosen && global) {
    // workspace 没有 typescript：找全局 typescript（相对全局 LS 的 bin 目录，
    // npm 全局布局 <prefix>/bin + <prefix>/lib/node_modules）。
    const globalTsDir = findGlobalPackageDir(path.dirname(global.path), "typescript");
    if (globalTsDir && existsSync(path.join(globalTsDir, "lib", "tsserver.js"))) {
      return {
        command: chosen.path,
        args,
        shell: chosen.shell,
        initializationOptions: { tsserver: { path: path.join(globalTsDir, "lib") } },
      };
    }
  }
  return npxSpec;
}

/** Go：gopls，无 go.mod 时不启动（避免把 $HOME 当模块根）。 */
function gopls(): LspServer {
  return {
    id: "gopls",
    name: "Go (gopls)",
    extensions: [".go"],
    root: (file) => strictNearestRoot(file, ["go.mod"]),
    spawn: () => ({ command: "gopls", args: ["serve"] }),
    installHint: "Install gopls: https://pkg.go.dev/golang.org/x/tools/gopls#section-readme",
  };
}

/** Python：pyright。 */
function pyright(workspaceRoot: string): LspServer {
  return {
    id: "pyright",
    name: "Python (Pyright)",
    extensions: [".py", ".pyi"],
    root: (file) =>
      nearestRoot(
        file,
        ["pyrightconfig.json", "pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"],
        workspaceRoot,
      ),
    ...nodeResolve({
      bin: "pyright-langserver",
      args: ["--stdio"],
      npxPackages: ["pyright"],
    }),
    installHint: "Install with: npm i -g pyright",
  };
}

/** Rust：rust-analyzer。 */
function rustAnalyzer(): LspServer {
  return {
    id: "rust-analyzer",
    name: "Rust (rust-analyzer)",
    extensions: [".rs"],
    root: (file) => strictNearestRoot(file, ["Cargo.toml"]),
    spawn: () => ({ command: "rust-analyzer", args: [] }),
    installHint: "Install rust-analyzer via rustup: rustup component add rust-analyzer",
  };
}

/** C/C++：clangd。compile_commands.json 不是必需的，找不到用 workspace 根。 */
function clangd(workspaceRoot: string): LspServer {
  return {
    id: "clangd",
    name: "C/C++ (clangd)",
    extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx"],
    root: (file) => nearestRoot(file, ["compile_commands.json", "compile_flags.txt", ".clangd"], workspaceRoot),
    spawn: () => ({ command: "clangd", args: ["--background-index", "--clang-tidy"] }),
    installHint: "Install clangd from your package manager or https://clangd.llvm.org/installation",
  };
}

/** Lua：lua-language-server。无标记文件时回退 workspace 根。 */
function lua(workspaceRoot: string): LspServer {
  return {
    id: "lua",
    name: "Lua (lua-language-server)",
    extensions: [".lua"],
    root: (file) => nearestRoot(file, [".luarc.json", ".luarc.jsonc"], workspaceRoot),
    spawn: () => ({ command: "lua-language-server", args: [] }),
    installHint: "Install lua-language-server: https://luals.github.io/#installation",
  };
}

/** Zig：zls，需要 build.zig / build.zig.zon。 */
function zls(): LspServer {
  return {
    id: "zls",
    name: "Zig (zls)",
    extensions: [".zig", ".zon"],
    root: (file) => strictNearestRoot(file, ["build.zig", "build.zig.zon"]),
    spawn: () => ({ command: "zls", args: [] }),
    installHint: "Install zls: https://github.com/zigtools/zls#installation",
  };
}

/** Ruby：ruby-lsp，需要 Gemfile。 */
function rubyLsp(): LspServer {
  return {
    id: "ruby-lsp",
    name: "Ruby (ruby-lsp)",
    extensions: [".rb"],
    root: (file) => strictNearestRoot(file, ["Gemfile"]),
    // bundle exec 保证用项目内版本；无 Gemfile 时 root 已返回 undefined 不会走到这里。
    spawn: () => ({ command: "bundle", args: ["exec", "ruby-lsp", "--stdio"] }),
    installHint: "Add to Gemfile: gem 'ruby-lsp', then bundle install",
  };
}

/** Elixir：elixir-ls，需要 mix.exs。 */
function elixirLs(): LspServer {
  return {
    id: "elixir-ls",
    name: "Elixir (elixir-ls)",
    extensions: [".ex", ".exs"],
    root: (file) => strictNearestRoot(file, ["mix.exs"]),
    spawn: () => ({ command: "elixir-ls", args: [] }),
    installHint: "Install elixir-ls: https://github.com/elixir-lsp/elixir-ls#installation",
  };
}

/** Swift：sourcekit-lsp，有 Package.swift 用其目录，否则回退 workspace 根。 */
function sourcekit(workspaceRoot: string): LspServer {
  return {
    id: "sourcekit",
    name: "Swift (sourcekit-lsp)",
    extensions: [".swift"],
    root: (file) => nearestRoot(file, ["Package.swift"], workspaceRoot),
    spawn: () => ({ command: "sourcekit-lsp", args: [] }),
    installHint: "Install sourcekit-lsp via Swift toolchain: https://github.com/swiftlang/sourcekit-lsp",
  };
}

/** Svelte：svelte-language-server。 */
function svelte(workspaceRoot: string): LspServer {
  return {
    id: "svelte",
    name: "Svelte",
    extensions: [".svelte"],
    root: (file) => nearestRoot(file, ["package.json", "svelte.config.js", "svelte.config.ts"], workspaceRoot),
    ...nodeResolve({
      bin: "svelteserver",
      args: ["--stdio"],
      npxPackages: ["svelte-language-server"],
    }),
    installHint: "Install with: npm i -g svelte-language-server",
  };
}

/** Vue：vue-language-server（Volar）。 */
function vue(workspaceRoot: string): LspServer {
  return {
    id: "vue",
    name: "Vue (Volar)",
    extensions: [".vue"],
    root: (file) => nearestRoot(file, ["package.json"], workspaceRoot),
    // bin 是 vue-language-server（Volar，@vue/language-server 提供），不是已停更的
    // 旧 vue-language-server（Vetur/vls）包。
    ...nodeResolve({
      bin: "vue-language-server",
      args: ["--stdio"],
      npxPackages: ["@vue/language-server"],
    }),
    installHint: "Install with: npm i -g @vue/language-server",
  };
}

/** Bash：bash-language-server。无标记文件，回退 workspace 根。 */
function bashServer(workspaceRoot: string): LspServer {
  return {
    id: "bash",
    name: "Bash (bash-language-server)",
    extensions: [".sh", ".bash", ".zsh"],
    root: (file) => nearestRoot(file, [".bashrc", ".shellcheckrc"], workspaceRoot),
    ...nodeResolve({
      bin: "bash-language-server",
      args: ["start"],
    }),
    installHint: "Install with: npm i -g bash-language-server",
  };
}

/** YAML：yaml-language-server。 */
function yaml(workspaceRoot: string): LspServer {
  return {
    id: "yaml",
    name: "YAML",
    extensions: [".yaml", ".yml"],
    root: (file) => nearestRoot(file, [], workspaceRoot),
    ...nodeResolve({
      bin: "yaml-language-server",
      args: ["--stdio"],
    }),
    installHint: "Install with: npm i -g yaml-language-server",
  };
}

// ───────────────────────── lint / 额外语言 server ─────────────────────────

/**
 * ESLint：vscode-eslint-language-server（社区也有 eslint-language-server，二选一）。
 * 主要走 pull 诊断；与 typescript server 并行扇出，互不干扰。
 */
function eslint(workspaceRoot: string): LspServer {
  return {
    id: "eslint",
    name: "ESLint",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".vue", ".svelte"],
    root: (file) =>
      strictNearestRoot(file, [
        "eslint.config.js",
        "eslint.config.mjs",
        "eslint.config.cjs",
        ".eslintrc",
        ".eslintrc.js",
        ".eslintrc.json",
        ".eslintrc.cjs",
        ".eslintrc.yaml",
        ".eslintrc.yml",
      ]) ?? nearestRoot(file, ["package.json"], workspaceRoot),
    // 注意：npm 上没有 `vscode-eslint-language-server` 这个包（会 404）。它的 bin 由
    // `vscode-langservers-extracted` 提供（该包同时打包 css/html/json/eslint 四个 server）。
    // 本地/全局装过后 bin 名就是 vscode-eslint-language-server；npx 兜底时用 -p 装那个包。
    ...nodeResolve({
      bin: "vscode-eslint-language-server",
      args: ["--stdio"],
      npxPackages: ["vscode-langservers-extracted"],
    }),
    installHint: "Install with: npm i -g vscode-langservers-extracted",
  };
}

/** Oxlint：只 pull 诊断，极快。 */
function oxlint(workspaceRoot: string): LspServer {
  return {
    id: "oxlint",
    name: "Oxlint",
    extensions: [".ts", ".tsx", ".js", ".jsx"],
    root: (file) =>
      nearestRoot(file, [".oxlintrc.json", ".oxlintrc.jsonc", "oxlint.json", "package.json"], workspaceRoot),
    // oxlint 的 LSP 不单独发包：`oxlint` 包本身提供 `oxlint --lsp`（曾用名
    // oxc_language-server 已不存在，直接 npx 会 404）。
    ...nodeResolve({
      bin: "oxlint",
      args: ["--lsp"],
    }),
    installHint: "Install with: npm i -g oxlint",
  };
}

/** Biome：lint + format 诊断，只 pull。新版用 `biome lsp-proxy`，旧版 `biome start`。 */
function biome(workspaceRoot: string): LspServer {
  return {
    id: "biome",
    name: "Biome",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".json", ".css"],
    root: (file) =>
      nearestRoot(file, ["biome.json", "biome.jsonc"], workspaceRoot) ??
      nearestRoot(file, ["package.json"], workspaceRoot),
    // 本地/全局 bin 是 biome，启动子命令 lsp-proxy；npx 兜底时装 @biomejs/biome 包再跑 biome。
    ...nodeResolve({
      bin: "biome",
      args: ["lsp-proxy"],
      npxPackages: ["@biomejs/biome"],
    }),
    installHint: "Install with: npm i -g @biomejs/biome",
  };
}

/** Deno：与 typescript server 互斥（typescript root 排除 deno.json）。 */
function deno(): LspServer {
  return {
    id: "deno",
    name: "Deno",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"],
    root: (file) => strictNearestRoot(file, ["deno.json", "deno.jsonc"]),
    spawn: () => ({ command: "deno", args: ["lsp"] }),
    installHint: "Install Deno: https://docs.deno.com/runtime/getting_started/installation/",
  };
}

/** Astro：astro-ls。 */
function astro(workspaceRoot: string): LspServer {
  return {
    id: "astro",
    name: "Astro",
    extensions: [".astro"],
    root: (file) => nearestRoot(file, ["package.json", "astro.config.mjs", "astro.config.ts"], workspaceRoot),
    // 包 @astrojs/language-server 提供的 bin 叫 astro-ls（不是 @astrojs/language-server）。
    ...nodeResolve({
      bin: "astro-ls",
      args: ["--stdio"],
      npxPackages: ["@astrojs/language-server"],
    }),
    installHint: "Install with: npm i -g @astrojs/language-server",
  };
}

/** Prisma：prisma-language-server，按 .prisma 扩展名（schema.prisma）。 */
function prisma(): LspServer {
  return {
    id: "prisma",
    name: "Prisma",
    extensions: [".prisma"],
    // 标记用 "prisma/schema.prisma" 子路径：findUp 会在每个祖先目录下检查
    // <dir>/prisma/schema.prisma，命中时根为 prisma/ 的父目录（项目根），而非 prisma/ 自身。
    root: (file) => strictNearestRoot(file, ["prisma/schema.prisma"]),
    ...nodeResolve({
      bin: "prisma-language-server",
      args: ["--stdio"],
      npxPackages: ["@prisma/language-server"],
    }),
    installHint: "Install with: npm i -g @prisma/language-server",
  };
}

/** Terraform：terraform-ls serve，根为 .tf 所在模块根（向上找含 .tf 的目录边界）。 */
function terraform(): LspServer {
  return {
    id: "terraform",
    name: "Terraform (terraform-ls)",
    extensions: [".tf"],
    // terraform-ls 期望以模块根启动；这里简单用最近的含 .tf 的祖先目录（含版本标记更佳，但保守用文件目录上溯）。
    root: (file) => strictNearestRoot(file, [".terraform-version", ".terraform.lock.hcl"]) ?? dirOf(file),
    spawn: () => ({ command: "terraform-ls", args: ["serve"] }),
    installHint: "Install terraform-ls: https://github.com/hashicorp/terraform-ls#installation",
  };
}

/**
 * Dockerfile：docker-langserver。按完整文件名 "Dockerfile" 匹配（无扩展名），
 * 也匹配 .dockerfile。根回退 workspace。
 */
function dockerfile(workspaceRoot: string): LspServer {
  return {
    id: "dockerfile",
    name: "Dockerfile",
    // 无扩展名文件（Dockerfile）由 manager 按完整文件名匹配；.dockerfile 走扩展名。
    extensions: ["Dockerfile", ".dockerfile"],
    root: (file) => nearestRoot(file, ["Dockerfile"], workspaceRoot),
    spawn: (): LspSpawnSpec => ({ command: "docker-langserver", args: ["--stdio"] }),
    // docker-langserver 的 bin 由 dockerfile-language-server-nodejs 提供（bin 名与包名不同）。
    npxFallback: (root) =>
      buildNpxCommand({
        bin: "docker-langserver",
        root,
        args: ["--stdio"],
        npxPackages: ["dockerfile-language-server-nodejs"],
      }),
    installHint: "Install with: npm i -g dockerfile-language-server-nodejs",
  };
}

/** PHP：intelephense。 */
function intelephense(): LspServer {
  return {
    id: "intelephense",
    name: "PHP (intelephense)",
    extensions: [".php"],
    root: (file) => strictNearestRoot(file, ["composer.json"]) ?? undefined,
    ...nodeResolve({
      bin: "intelephense",
      args: ["--stdio"],
    }),
    installHint: "Install with: npm i -g intelephense",
  };
}

/** Dart：dart language-server，需要 pubspec.yaml。 */
function dart(): LspServer {
  return {
    id: "dart",
    name: "Dart",
    extensions: [".dart"],
    root: (file) => strictNearestRoot(file, ["pubspec.yaml"]),
    spawn: () => ({ command: "dart", args: ["language-server", "--client-ls=stdio"] }),
    installHint: "Install Dart SDK: https://dart.dev/get-dart",
  };
}

// ───────────────────────── 辅助 ─────────────────────────

/**
 * Node 生态 server 的 spawn 解析对：spawn 走"本地优先、npx 兜底"（resolveBinOrNpx），
 * npxFallback 从同一份解析参数派生纯 npx 命令，供 manager 在握手失败后降级重试
 * （见 types.ts LspServer.npxFallback 的说明）。
 */
function nodeResolve(opts: Omit<ResolveBinOptions, "root">): Pick<LspServer, "spawn" | "npxFallback"> {
  return {
    spawn: (root) => resolveBinOrNpx({ ...opts, root }),
    npxFallback: (root) => buildNpxCommand({ ...opts, root }),
  };
}

/** 返回文件所在目录（用于 terraform 这类无明确标记文件、退而求其次的根）。 */
function dirOf(file: string): string {
  return path.dirname(file);
}
