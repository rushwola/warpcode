/**
 * file 插件构建器：esbuild 把插件 TS 入口打成自包含 ESM bundle。
 *
 * 两个关键设计：
 * 1. bundle + platform node：插件目录自包含，type-only 的 warpcode/kernel-types
 *    导入在打包时被擦除，产物里没有任何内核运行时 require（测试有 grep 断言）；
 * 2. outfile 文件名带入口 mtime：每次 reload 都是新 file:// URL，天然绕过 ESM
 *    模块缓存，不做 loader hook / --expose-internals 类 HMR。已知边界：只改附属
 *    文件、入口 mtime 不变时文件名不变——信任 hash 仍会变（hash 绑定整个产物），
 *    彻底的内容 hash 命名是 stage §12.2 登记的退路。
 */
import { build as esbuild } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface BuildPluginOptions {
  /** 插件名（缓存文件名前缀，已在 manifest 层做过安全字符校验）。 */
  name: string;
  /** 入口 TS 的绝对路径。 */
  entry: string;
  /** 缓存目录（默认 node_modules/.cache/warpcode-plugins，已被 gitignore 覆盖）。 */
  cacheDir: string;
}

export interface BuildArtifact {
  /** 构建产物绝对路径（.mjs），调用方用 pathToFileURL 转 URL 后动态 import。 */
  outfile: string;
  /** 产物 sha256（hex）；信任记录绑定这个 hash 而非入口源文件。 */
  artifactHash: string;
}

/** 对构建产物算 sha256；任何字节变化都会改变信任判定。 */
function hashFile(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/**
 * 执行打包。esbuild 失败时原样抛 BuildFailure（含结构化诊断），
 * 由 loader 编排层捕获并投影 pluginLoadError，这里不吞错误。
 */
export async function buildPlugin(options: BuildPluginOptions): Promise<BuildArtifact> {
  const { name, entry, cacheDir } = options;
  // 取整避免浮点 mtime 进文件名；秒级以下的连续保存靠 mtime 单调递增区分。
  const mtimeMs = Math.round(statSync(entry).mtimeMs);
  const outfile = join(cacheDir, `${name}-${mtimeMs}.mjs`);

  mkdirSync(cacheDir, { recursive: true });
  await esbuild({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile,
    // 插件代码与宿主同 Node 版本，node 内置依赖 external 即可，无需打进 bundle。
    packages: "external",
    logLevel: "silent", // 错误经异常对象回传，避免 esbuild 直接打控制台。
  });

  return { outfile, artifactHash: hashFile(outfile) };
}
