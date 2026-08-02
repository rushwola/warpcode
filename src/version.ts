/**
 * 读取编译产物旁的 package.json，拿到当前版本号。
 *
 * 用 readFileSync + 手动定位，而不是 `import pkg from "../package.json"`：
 * - ESM + tsc 下直接 import JSON 需要 resolveJsonModule，且 rootDir=src 时
 *   导入根目录的 package.json 会被 TS 视为"超出 rootDir"报错
 * - createRequire 在 tsx 运行 src/ 时锚点是 src/version.ts，在编译后锚点是
 *   dist/version.js，两种情况下 ../package.json 都指向正确位置，但 tsc 仍可能
 *   静态解析 require 路径并触发 rootDir 警告
 *
 * 所以用 fileURLToPath 定位当前模块，再去读邻居 package.json，运行时解析、
 * 编译期零静态依赖。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

function readVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(here, "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const VERSION: string = readVersion();
