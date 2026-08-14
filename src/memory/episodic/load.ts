/**
 * 记忆加载器。
 *
 * 纯数据加载，不做任何 prompt 格式化。通过 discover 发现文件，
 * 解析 frontmatter，逐文件校验，施加大小控制，返回结构化 LoadedMemory。
 */

import { readFile } from "node:fs/promises";
import { discoverMemoryFiles } from "./discover.js";
import { parseFrontmatter } from "./frontmatter.js";
import { validateMemoryType, validateSlug } from "./slug-validator.js";
import { truncateUtf8 } from "./size.js";
import {
  MAX_MEMORY_FILE_SIZE,
  MAX_TOTAL_MEMORY_SIZE,
  type LoadedMemory,
  type MemoryEntry,
} from "./types.js";

/**
 * 从磁盘加载所有经验记忆（纯数据，无 prompt 格式）。
 *
 * 流程：
 * 1. discover 发现所有主题文件
 * 2. 逐个解析 frontmatter 和正文，校验必填字段
 * 3. 单文件正文超过 2KB 时截断
 * 4. 按 updatedAt 从新到旧排序
 * 5. 累加正文字节数，超过 32KB 时丢弃最旧的条目
 */
export async function loadEpisodicMemory(
  workspaceRoot: string,
  options: { enabled?: boolean } = {},
): Promise<LoadedMemory | null> {
  // v0.21：开关由 bootstrap 据 config.features.memory 传入，不再在此直读 process.env。
  // enabled 缺省视为 true（独立调用方/测试的默认行为不变）。
  if (options.enabled === false) return null;

  const discovered = await discoverMemoryFiles(workspaceRoot);
  if (discovered.length === 0) return null;

  const entries: MemoryEntry[] = [];

  for (const { path, type, slug } of discovered) {
    try {
      const raw = await readFile(path, "utf8");
      const parsed = parseFrontmatter(raw);

      if (!parsed) {
        console.warn(`[memory] Skipping ${path}: missing or malformed frontmatter.`);
        continue;
      }

      // frontmatter 必须与目录和文件名一致，避免用户手工移动/复制文件后
      // 把 project 目录中的内容伪装成 user 记忆等语义错位。
      let entryType;
      let entrySlug;
      try {
        entryType = validateMemoryType(parsed.attrs.type);
        entrySlug = validateSlug(parsed.attrs.slug);
        if (entryType !== type || entrySlug !== slug) {
          console.warn(
            `[memory] Skipping ${path}: frontmatter type/slug does not match its directory and filename.`,
          );
          continue;
        }
      } catch {
        console.warn(
          `[memory] Skipping ${path}: invalid type/slug in frontmatter.`,
        );
        continue;
      }

      // 内容截断（单文件上限，按 UTF-8 字节而不是 JS 字符数量）
      const truncatedContent = truncateUtf8(parsed.content, MAX_MEMORY_FILE_SIZE);
      const content = truncatedContent.value;
      const truncated = truncatedContent.truncated;

      const createdAt = parsed.attrs.created;
      const updatedAt = parsed.attrs.updated;
      if (
        !createdAt ||
        !updatedAt ||
        !Number.isFinite(new Date(createdAt).getTime()) ||
        !Number.isFinite(new Date(updatedAt).getTime()) ||
        !parsed.content.trim()
      ) {
        console.warn(
          `[memory] Skipping ${path}: missing/invalid timestamps or empty content.`,
        );
        continue;
      }

      entries.push({
        path,
        type: entryType,
        slug: entrySlug,
        createdAt,
        updatedAt,
        why: parsed.attrs.why ?? "",
        content,
        truncated,
      });
    } catch (err) {
      console.warn(`[memory] Skipping ${path}: ${(err as Error).message}.`);
    }
  }

  if (entries.length === 0) return null;

  // 按更新时间从新到旧排序
  entries.sort(
    (a, b) =>
      new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );

  // 总量截断：按序保留不超过 MAX_TOTAL_MEMORY_SIZE 的条目
  let totalBytes = 0;
  const kept: MemoryEntry[] = [];
  let dropped = 0;

  for (const entry of entries) {
    const byteLen =
      Buffer.byteLength(entry.content, "utf8") +
      Buffer.byteLength(entry.why, "utf8");
    if (totalBytes + byteLen > MAX_TOTAL_MEMORY_SIZE) {
      dropped++;
      continue;
    }
    totalBytes += byteLen;
    kept.push(entry);
  }

  return {
    entries: kept,
    totalBytes,
    wasTruncated: dropped > 0,
    droppedCount: dropped,
  };
}