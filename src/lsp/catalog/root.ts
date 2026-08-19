/**
 * 项目根发现辅助。
 *
 * 不同 language server 对"项目根"的定义不同：TypeScript 找 tsconfig.json，Go 找 go.mod。
 * 这里提供两个共享策略，供 catalog 中各 server 的 `root()` 复用：
 *   - nearestRoot：从文件所在目录向上查找任一 include 标记，找不到回退到 workspace root；
 *   - strictNearestRoot：同上但找不到返回 undefined（无项目不启动，如 gopls 无 go.mod）。
 *
 * 所有返回都是绝对路径。
 */
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * 从 filePath 所在目录向上逐级查找包含任一 include 标记文件/目录的目录。
 *
 * @param include 标记名列表（如 ["tsconfig.json", "jsconfig.json"]）。
 * @param exclude 命中这些标记则**不**把该目录作为根（例如 typescript 排除 deno.json，
 *                让 deno server 接管 Deno 项目）。
 * @param workspaceRoot 找不到任何标记时的回退根目录。
 * @returns 找到的项目根绝对路径，或 workspaceRoot 回退。
 */
export function nearestRoot(
  filePath: string,
  include: string[],
  workspaceRoot: string,
  exclude?: string[],
): string | undefined {
  const result = findUp(filePath, include, exclude);
  // exclude 命中表示"明确不要用本 server"（如 typescript 遇到 deno.json），此时即使
  // 找不到 include 标记也不能回退 workspace root，必须返回 undefined 让 server 不启动。
  if (result.excluded) return undefined;
  return result.dir ?? workspaceRoot;
}

/** 同 nearestRoot，但找不到标记时返回 undefined（调用方据此不启动该 server）。 */
export function strictNearestRoot(
  filePath: string,
  include: string[],
  exclude?: string[],
): string | undefined {
  const result = findUp(filePath, include, exclude);
  return result.excluded ? undefined : result.dir;
}

type FindResult = { dir?: string; excluded: boolean };

/**
 * 从文件目录向上查找：
 *   - 命中任一 include 标记 → 返回该目录；
 *   - 命中任一 exclude 标记 → 标记 excluded（表示该项目应交给别的 server，本 server 不启动）；
 *   - 走到文件系统根都没命中 → dir 为 undefined。
 */
function findUp(filePath: string, include: string[], exclude?: string[]): FindResult {
  let dir = path.dirname(path.resolve(filePath));
  const { root } = path.parse(dir);
  while (true) {
    if (exclude?.some((name) => existsSync(path.join(dir, name)))) {
      return { excluded: true };
    }
    if (include.some((name) => existsSync(path.join(dir, name)))) {
      return { dir, excluded: false };
    }
    if (dir === root) return { excluded: false };
    const parent = path.dirname(dir);
    if (parent === dir) return { excluded: false };
    dir = parent;
  }
}
