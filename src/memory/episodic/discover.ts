/**
 * 记忆文件发现器。
 *
 * 扫描 `<workspace>/.loopforge/memory/<type>/<slug>.md` 目录树。
 * 不做父目录级联，只扫描项目本地。
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { MemoryType } from "./types.js";
import { VALID_MEMORY_TYPES } from "./slug-validator.js";
import {
  assertSafeMemoryDirectories,
  assertSafeMemoryFile,
} from "./path-safety.js";

/** 发现到的记忆文件信息。 */
export type DiscoveredMemoryFile = {
  path: string;
  type: MemoryType;
  slug: string;
};

/**
 * 扫描项目本地的 memory 目录，返回所有已保存的主题文件。
 *
 * 目录不存在属于正常情况（用户还没有写过任何记忆），返回空数组。
 */
export async function discoverMemoryFiles(
  workspaceRoot: string,
): Promise<DiscoveredMemoryFile[]> {
  const memoryRoot = join(workspaceRoot, ".loopforge", "memory");

  // memory 目录不存在时 helper 正常返回；存在 symlink/非目录时抛出，
  // 由 bootstrap 捕获并回退到无记忆模式。
  await assertSafeMemoryDirectories(workspaceRoot);

  const results: DiscoveredMemoryFile[] = [];

  for (const type of VALID_MEMORY_TYPES) {
    const typeDir = join(memoryRoot, type);
    await assertSafeMemoryDirectories(workspaceRoot, type);
    let files: string[];
    try {
      files = await readdir(typeDir);
    } catch {
      // 某个 type 子目录不存在是正常的（用户还没写过该类型记忆）
      continue;
    }

    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      if (file === "MEMORY.md") continue;
      const filePath = join(typeDir, file);
      await assertSafeMemoryFile(filePath);
      const slug = file.slice(0, -3);
      results.push({ path: filePath, type, slug });
    }
  }

  return results;
}