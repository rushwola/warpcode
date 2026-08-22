/**
 * v1.2.2 跨根工具所需的 reference 目录枚举 + 递归遍历辅助（list_files / glob / grep 的
 * scope="reference:<name>" / scope="all" 路径）。
 *
 * 与 src/workspace/walk.ts 平行——workspace 那个只走 workspaceRoot；reference 目录在
 * workspace 外，需要独立的 fs 遍历。复用相同的忽略规则（DEFAULT_IGNORED_DIRECTORY_NAMES）
 * 保证 reference 目录里的 node_modules / .git / dist 等也被跳过——这些目录往往来自
 * 物化的 git 仓库（git ls-files 阶段已过滤 tracked，但 untracked 物化或 local reference
 * 可能含生成物）。
 *
 * 返回的路径形态是 `@<refName>/<relPath>`——与 ProjectIndexService.attachReference 写入
 * FileIndex 的 prefix 保持一致。grep / glob / list_files 拿到这个 path 后既能给
 * workspace.resolvePath 解析回 absPath（用于 stat / readFile），也是模型可直接喂给
 * read_file("@sdk/...") 的形态。
 */
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import { WarpcodeError } from "../utils/errors.js";
import { isIgnoredDirectoryName } from "../workspace/ignore.js";
import type { WorkspaceFileEntry } from "../workspace/types.js";

/** list_files 在 reference 目录下返回的 entry 形态——和 WorkspaceDirEntry 平行但多带 reference prefix。 */
export type ReferenceDirEntry = {
  name: string;
  /** 形如 "@sdk/src" 或 "@sdk/src/auth.ts"——与 find_file / read_file 输入语法一致。 */
  path: string;
  type: "file" | "directory";
};

/**
 * 递归遍历 reference 根目录下的所有普通文件。
 *
 * 与 src/workspace/workspace.ts 的 walkWorkspaceFiles 同形态：跳过 symlink 指向的目录
 * （直接用 lstat + isFile/isDirectory 判断，不跟 symlink），跳过默认 ignore 目录。
 *
 * 不抛 ENOENT——reference 物化失败时 absDir 可能不存在；这种情况下工具应已经感知（用
 * ReferenceService.getAttached() 取 status），不会走到这一步；如果走到了，让上游
 * 抛出的 IO 错误冒到 ToolExecutor 转成 tool_result 错误，而不是吞掉。
 */
export async function* walkReferenceFiles(
  absDir: string,
  refName: string,
): AsyncIterable<WorkspaceFileEntry> {
  yield* walkInternal(absDir, refName, absDir);
}

async function* walkInternal(
  rootAbsDir: string,
  refName: string,
  currentAbs: string,
): AsyncIterable<WorkspaceFileEntry> {
  let stat;
  try {
    stat = await lstat(currentAbs);
  } catch (err) {
    throw new WarpcodeError(
      `reference "${refName}" path "${currentAbs}" is not accessible: ${(err as Error).message}`,
    );
  }

  if (stat.isFile()) {
    yield {
      path: `@${refName}/${toRel(rootAbsDir, currentAbs)}`,
      absolutePath: currentAbs,
    };
    return;
  }

  if (!stat.isDirectory()) {
    return;
  }

  const entries = await readdir(currentAbs, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      // 与 workspace.walkFiles 一致：不跟随 symlink（避免递归逃出 reference 根）。
      continue;
    }
    const childAbs = path.join(currentAbs, entry.name);
    if (entry.isDirectory()) {
      if (isIgnoredDirectoryName(entry.name)) continue;
      yield* walkInternal(rootAbsDir, refName, childAbs);
      continue;
    }
    if (entry.isFile()) {
      yield {
        path: `@${refName}/${toRel(rootAbsDir, childAbs)}`,
        absolutePath: childAbs,
      };
    }
  }
}

/**
 * 列出 reference 根目录下指定子目录的直接子项（不递归）。
 *
 * subPath 相对 absDir——"" 或 "." 表示列 absDir 自身。模型传入的 scope=reference:<name>
 * 不带子路径时调这个；带 path 时 scope 字段应该同时携带 path（参考现有 list_files 的 path
 * 字段语义），但本函数也接受 subPath 以兼容未来扩展。
 *
 * 返回的 entry.path 形如 "@sdk/src"（目录）或 "@sdk/src/auth.ts"（文件）。
 */
export async function listReferenceFiles(
  absDir: string,
  refName: string,
  subPath: string = "",
): Promise<ReferenceDirEntry[]> {
  const targetAbs = subPath ? path.resolve(absDir, subPath) : absDir;
  let stat;
  try {
    stat = await lstat(targetAbs);
  } catch (err) {
    throw new WarpcodeError(
      `reference "${refName}" path "${targetAbs}" is not accessible: ${(err as Error).message}`,
    );
  }

  if (!stat.isDirectory()) {
    throw new WarpcodeError(
      `reference "${refName}" path "${targetAbs}" is not a directory (use grep instead of list_files for files)`,
    );
  }

  const entries = await readdir(targetAbs, { withFileTypes: true });
  return entries
    .filter((entry) => {
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) return !isIgnoredDirectoryName(entry.name);
      return entry.isFile();
    })
    .map((entry) => ({
      name: entry.name,
      path: `@${refName}/${toRel(absDir, path.join(targetAbs, entry.name))}`,
      type: entry.isDirectory() ? ("directory" as const) : ("file" as const),
    }));
}

function toRel(rootAbsDir: string, absPath: string): string {
  const rel = path.relative(rootAbsDir, absPath);
  return rel === "" ? "" : rel.split(path.sep).join("/");
}
