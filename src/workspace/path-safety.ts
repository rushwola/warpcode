import path from "node:path";

import { WarpcodeError } from "../utils/errors.js";

/**
 * 路径越界错误。
 *
 * 单独定义错误类型，方便测试和后续工具执行层把路径安全问题转换成明确的
 * tool_result 错误，而不是把底层路径细节直接泄漏出去。
 */
export class WorkspacePathError extends WarpcodeError {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

/**
 * 将输入路径解析为位于 workspace root 内的安全绝对路径。
 *
 * 这个函数负责三件事：
 * 1. 把 root 标准化成绝对路径。
 * 2. 把 inputPath 解析成绝对路径。
 * 3. 检查解析后的路径是否仍在 root 内。
 *
 * 任何试图通过 `..` 或 workspace 外绝对路径逃逸 root 的输入都会被拒绝。
 */
export function resolveSafePath(root: string, inputPath: string): string {
  const normalizedRoot = path.resolve(root);
  const resolvedPath = path.resolve(normalizedRoot, inputPath);

  if (!isPathInsideRoot(normalizedRoot, resolvedPath)) {
    throw new WorkspacePathError("Path is outside workspace root.");
  }

  return resolvedPath;
}

/**
 * v1.2.2：解析 `@<ref>/<path>` 形式的 reference 路径，返回绝对路径。
 *
 * 与 `resolveSafePath` 平行的函数——不修改原 workspace 行为，只是新增一个 reference 专用入口。
 * `referenceRoots` 是 `absDir → reference name` 的索引（来自 ReferenceService）。
 *
 * 抛出 WorkspacePathError 的场景：
 * - 路径形式 `@<ref>/...` 但 `<ref>` 不在 allowlist 中（"unknown reference"）
 * - 解析后的绝对路径逃出 reference root（".."）
 */
export function resolveSafeReferencePath(
  referenceRoots: ReadonlyMap<string, string>, // name → absDir
  inputPath: string,
): { name: string; absolute: string } {
  if (!inputPath.startsWith("@")) {
    throw new WorkspacePathError(`resolveSafeReferencePath requires @-prefixed path, got "${inputPath}"`);
  }

  const slash = inputPath.indexOf("/");
  if (slash === -1) {
    throw new WorkspacePathError(`reference path "${inputPath}" must include a subpath after @<name>/`);
  }

  const refName = inputPath.slice(1, slash);
  const refAbsDir = referenceRoots.get(refName);
  if (refAbsDir === undefined) {
    throw new WorkspacePathError(`unknown reference "${refName}"; check the "references" array in warpcode.jsonc`);
  }

  const relPath = inputPath.slice(slash + 1);
  const absolute = path.resolve(refAbsDir, relPath);

  if (!isPathInsideRoot(refAbsDir, absolute)) {
    throw new WorkspacePathError(`reference path escapes its root: ${inputPath}`);
  }

  return { name: refName, absolute };
}

/**
 * 判断 target 是否位于 root 内部。
 *
 * 这里不直接使用 `startsWith`，因为 `/project-other` 也会以 `/project` 开头。
 * `path.relative` 可以更准确地表达 target 相对 root 的位置：
 *
 * - 返回空字符串：target 就是 root。
 * - 返回普通相对路径：target 在 root 内。
 * - 返回以 `..` 开头：target 在 root 外。
 * - 返回绝对路径：在 Windows 等平台上表示两者不在同一根路径下。
 */
export function isPathInsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
