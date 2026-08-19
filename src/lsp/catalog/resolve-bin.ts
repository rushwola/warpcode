/**
 * Node 生态 LSP server 的启动命令解析：**本地优先，npx 兜底**。
 *
 * 为什么需要它：catalog 里 Node 系 server（typescript/eslint/oxlint/biome...）默认用
 * `npx -y -p <pkg> <bin>` 启动。npx 即使在用户已全局/项目安装的情况下，也会把包装进
 * 自己的隔离缓存重新下载（国内网络又慢又容易失败）。本工具在 spawn 前先找现成的可执行
 * 文件，找到了直接跑（离线、毫秒级），找不到才回退到 npx 联网拉取。
 *
 * 解析顺序（命中即用）：
 *   1. 项目本地：<root>/node_modules/.bin/<bin>（root 是该 server 发现的项目根，
 *      本地安装的版本最贴合项目，且同目录下的 typescript 等兄弟依赖能被自然解析）；
 *   2. 全局安装：PATH 上的 <bin>（`npm i -g` 装的，离线可用）；
 *   3. npx 兜底：`npx -y -p <pkg>... <bin>`（都没有时联网拉取，包列表/版本可钉死）。
 *
 * 跨平台：Windows 下 node_modules/.bin 里是 .cmd/.ps1，PATH 查找要叠加 PATHEXT。
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
export type ResolvedCommand = {
  command: string;
  args: string[];
  /**
   * Windows 上解析到 .cmd/.bat shim 时为 true（必须经 shell 运行）；
   * npx 兜底与 POSIX 直接 exec 时为 false（防注入）。
   */
  shell?: boolean;
};

export type ResolveBinOptions = {
  /** 可执行文件名，如 "typescript-language-server" / "vscode-eslint-language-server" / "oxlint"。 */
  bin: string;
  /** 该 server 发现的项目根（据此查 <root>/node_modules/.bin）。 */
  root: string;
  /** 真正启动后追加给 server 的参数，如 ["--stdio"] 或 ["--lsp"]。 */
  args: string[];
  /**
   * npx 兜底时用 `-p` 安装的包列表（可带版本钉死，如 ["typescript@^5.7", ...]）。
   * 缺省用 [bin]。多个包用于 server 与运行时兄弟依赖分开发布的情况（如 TS 需要 typescript）。
   */
  npxPackages?: string[];
  /**
   * npx 兜底时实际执行的入口 bin（默认同 bin）。当包名与 bin 不同时用——
   * 例如包是 vscode-langservers-extracted、bin 是 vscode-eslint-language-server。
   */
  npxBin?: string;
};

/** Windows 可执行后缀（取自 PATHEXT，缺省给一组常见值）。 */
const WIN_EXTS = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.PS1")
  .split(";")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

function isExecutableFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 查找结果：绝对路径 + 是否需要经 shell（Windows .cmd/.bat shim 需要 shell:true）。 */
export type FoundBin = { path: string; shell: boolean };

function needsShell(p: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(p);
}

/** 在 <root>/node_modules/.bin 下找 bin（Windows 试 .cmd/.ps1 等后缀）。 */
export function findLocalBin(root: string, bin: string): FoundBin | undefined {
  const binDir = path.join(root, "node_modules", ".bin");
  const candidates = process.platform === "win32"
    ? [bin, ...WIN_EXTS.map((ext) => `${bin}${ext}`)]
    : [bin];
  for (const name of candidates) {
    const p = path.join(binDir, name);
    if (isExecutableFile(p)) return { path: p, shell: needsShell(p) };
  }
  return undefined;
}

/** 在 PATH 上找全局 bin（跨平台，Windows 叠加 PATHEXT）。 */
export function findGlobalBin(bin: string): FoundBin | undefined {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32"
    ? [bin, ...WIN_EXTS.map((ext) => `${bin}${ext}`)]
    : [bin];
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isExecutableFile(p)) return { path: p, shell: needsShell(p) };
    }
  }
  return undefined;
}

/**
 * 在全局 bin 目录旁按 npm 全局布局找包根目录：POSIX 是 `<prefix>/bin`（shim）+
 * `<prefix>/lib/node_modules/<pkg>`；Windows 是 `<prefix>` 本身放 shim +
 * `<prefix>/node_modules/<pkg>`。返回包根目录（如 `.../node_modules/typescript`），
 * 找不到返回 undefined。供需要探测"全局兄弟依赖"的 server 使用（如 TS-LS 找全局
 * typescript 传 tsserver.path）。
 */
export function findGlobalPackageDir(binDir: string, pkg: string): string | undefined {
  for (const dir of [
    path.resolve(binDir, "..", "lib", "node_modules", pkg),
    path.resolve(binDir, "..", "node_modules", pkg),
  ]) {
    if (isDirectory(dir)) return dir;
  }
  return undefined;
}

/**
 * 只构造 npx 兜底命令（不做本地/全局探测）。
 *
 * 两个使用方：resolveBinOrNpx 的第三步兜底；manager 握手失败后的降级重试
 * （LspServer.npxFallback，见 types.ts 的说明）。
 */
export function buildNpxCommand(opts: ResolveBinOptions): ResolvedCommand {
  const packages = opts.npxPackages ?? [opts.bin];
  const entry = opts.npxBin ?? opts.bin;
  return {
    command: "npx",
    args: ["-y", ...packages.flatMap((p) => ["-p", p]), entry, ...opts.args],
  };
}

/**
 * 解析启动命令。返回的对象直接喂给 LspServer.spawn() 的 {command, args}。
 */
export function resolveBinOrNpx(opts: ResolveBinOptions): ResolvedCommand {
  const { bin, root, args } = opts;

  // 1. 项目本地安装优先：最贴合项目版本，且兄弟依赖（typescript 等）在同一 node_modules
  //    下可被自然 require 到，不会出现"找不到 tsserver"。
  const local = findLocalBin(root, bin);
  if (local) {
    return { command: local.path, args, shell: local.shell };
  }

  // 2. 全局安装：npm i -g 装过就直接用，离线、毫秒级启动。
  const global = findGlobalBin(bin);
  if (global) {
    return { command: global.path, args, shell: global.shell };
  }

  // 3. 兜底：npx 联网拉取。用 -p 显式列出包（可钉版本），再执行入口 bin。
  return buildNpxCommand(opts);
}
