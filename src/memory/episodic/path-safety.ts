/** Auto-Memory 文件系统的符号链接防护。 */

import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { AgentLoomError } from "../../utils/errors.js";

/**
 * 断言已存在的 memory 路径组件不是符号链接。
 *
 * 缺失路径视为安全（调用方随后创建）；已存在但为 symlink 或非目录时拒绝。
 */
export async function assertSafeMemoryDirectories(
  workspaceRoot: string,
  type?: string,
): Promise<void> {
  const components = [".agentloom", "memory", ...(type ? [type] : [])];
  let current = workspaceRoot;

  for (const component of components) {
    current = join(current, component);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new AgentLoomError(
          `Memory path must not contain symbolic links: ${current}`,
        );
      }
      if (!info.isDirectory()) {
        throw new AgentLoomError(`Memory path is not a directory: ${current}`);
      }
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
  }
}

/** 断言已存在的目标文件不是 symlink/目录。 */
export async function assertSafeMemoryFile(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      throw new AgentLoomError(`Memory file must not be a symbolic link: ${path}`);
    }
    if (!info.isFile()) {
      throw new AgentLoomError(`Memory target is not a regular file: ${path}`);
    }
  } catch (err) {
    if (isNotFoundError(err)) return;
    throw err;
  }
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
