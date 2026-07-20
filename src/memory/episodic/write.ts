/**
 * 记忆文件写入器。
 *
 * 职责：主题文件 lay down + MEMORY.md 索引维护。
 * 权限确认由 write_memory 工具的 two-phase 流程和 PermissionGate 保证。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateSlug, validateMemoryType } from "./slug-validator.js";
import {
  assertSafeMemoryDirectories,
  assertSafeMemoryFile,
} from "./path-safety.js";
import { stringifyFrontmatter, parseFrontmatter } from "./frontmatter.js";
import {
  MAX_MEMORY_FILE_SIZE,
  type MemoryEntry,
  type MemoryType,
  type WriteMemoryParams,
  type WriteMemoryResult,
} from "./types.js";
import { LoopForgeError } from "../../utils/errors.js";

/**
 * 写入（或覆盖）一条记忆并维护 MEMORY.md 索引。
 *
 * 覆盖已有文件时保留 createdAt；更新 updatedAt。
 * 自定义的 MEMORY.md 索引行格式：`- [<type>] <slug>: <why> (<date>)`
 */
export async function writeMemoryFile(
  params: WriteMemoryParams,
): Promise<WriteMemoryResult> {
  // 输入校验（双重保险：prepare 阶段已做，commit 阶段再做一次）
  const type = validateMemoryType(params.type);
  const slug = validateSlug(params.slug);

  if (Buffer.byteLength(params.content, "utf8") > MAX_MEMORY_FILE_SIZE) {
    throw new LoopForgeError(
      `Memory content exceeds ${MAX_MEMORY_FILE_SIZE} byte limit.`,
    );
  }

  const memoryRoot = join(params.workspaceRoot, ".loopforge", "memory");
  const typeDir = join(memoryRoot, type);
  const filePath = join(typeDir, `${slug}.md`);
  const indexPath = join(memoryRoot, "MEMORY.md");

  // 拒绝符号链接重定向：memory 目录和目标文件都必须留在真实项目目录内。
  await assertSafeMemoryDirectories(params.workspaceRoot, type);
  await assertSafeMemoryFile(filePath);
  await assertSafeMemoryFile(indexPath);

  // 确保 type 子目录存在
  await mkdir(typeDir, { recursive: true });

  // 尝试读取已有文件以保留 createdAt
  let created = true;
  let createdAt = new Date().toISOString();
  try {
    const existing = await readFile(filePath, "utf8");
    created = false;
    const parsed = parseFrontmatter(existing);
    if (parsed && parsed.attrs.created) {
      createdAt = parsed.attrs.created;
    }
  } catch {
    // 文件不存在或格式错误，新建时使用当前时间
  }

  const now = new Date().toISOString();

  // 写入主题文件
  const frontmatter = stringifyFrontmatter({
    type,
    slug,
    created: createdAt,
    updated: now,
    why: params.why,
  });
  const fileContent = `${frontmatter}\n\n${params.content.trim()}\n`;
  await writeFile(filePath, fileContent, "utf8");

  // 更新 MEMORY.md 索引
  const indexUpdated = await updateIndex(indexPath, { type, slug, why: params.why, updatedAt: now });

  const entry: MemoryEntry = {
    path: filePath,
    type,
    slug,
    createdAt,
    updatedAt: now,
    why: params.why,
    content: params.content,
    truncated: false,
  };

  return { entry, created, indexUpdated };
}

type IndexEntry = { type: MemoryType; slug: string; why: string; updatedAt: string };

async function updateIndex(
  indexPath: string,
  entry: IndexEntry,
): Promise<boolean> {
  const dateStr = entry.updatedAt.slice(0, 10);
  const newLine = formatIndexLine(entry.type, entry.slug, entry.why, dateStr);

  let existingLines: string[] = [];
  try {
    const raw = await readFile(indexPath, "utf8");
    existingLines = raw.split("\n").filter((l) => l.trim() !== "");
  } catch {
    // 索引文件不存在，从头创建
    existingLines = ["# LoopForge Memory Index", ""];
  }

  // 按 type+slug 匹配已有的行，覆盖或追加
  const pattern = new RegExp(
    `^- \\[${escapeRegex(entry.type)}\\] ${escapeRegex(entry.slug)}: `,
  );
  const idx = existingLines.findIndex((l) => pattern.test(l));

  if (idx >= 0) {
    existingLines[idx] = newLine;
  } else {
    existingLines.push(newLine);
  }

  await writeFile(indexPath, existingLines.join("\n") + "\n", "utf8");
  return true;
}

function formatIndexLine(
  type: MemoryType,
  slug: string,
  why: string,
  date: string,
): string {
  const oneLineWhy = why.replace(/\s+/g, " ").trim();
  return `- [${type}] ${slug}: ${oneLineWhy} (${date})`;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}