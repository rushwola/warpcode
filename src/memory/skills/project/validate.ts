import { lstat, readdir, open } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, join } from "node:path";
import { WarpcodeError } from "../../../utils/errors.js";
import { SKILL_NAME_PATTERN } from "../types.js";
import {
  MAX_RESOURCE_FILE_BYTES,
  MAX_RESOURCES_PER_SKILL,
  MAX_SKILL_PACKAGE_BYTES,
  RESOURCE_TOP_DIRS,
  type SkillResourceEntry,
} from "./manifest.js";

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_PATTERN.test(name);
}

/** 断言 `.warpcode/skills` 路径链中已存在的组件均为真实目录。 */
export async function assertSafeSkillsRoot(workspaceRoot: string): Promise<void> {
  let current = workspaceRoot;
  for (const component of [".warpcode", "skills"]) {
    current = join(current, component);
    const info = await lstatIfExists(current);
    if (!info) return;
    if (info.isSymbolicLink()) {
      throw new WarpcodeError(`Skills path must not contain symbolic links: ${current}`);
    }
    if (!info.isDirectory()) {
      throw new WarpcodeError(`Skills path is not a directory: ${current}`);
    }
  }
}

/** 单个 skill 目录和 SKILL.md 也不能借 symlink 跳出 workspace。 */
export async function assertSafeSkillEntry(
  skillDirectory: string,
  skillFile: string,
): Promise<void> {
  const directoryInfo = await lstatIfExists(skillDirectory);
  if (!directoryInfo || !directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw new WarpcodeError(`Skill path is not a safe directory: ${skillDirectory}`);
  }

  const fileInfo = await lstatIfExists(skillFile);
  if (!fileInfo || !fileInfo.isFile() || fileInfo.isSymbolicLink()) {
    throw new WarpcodeError(`Skill file is not a safe regular file: ${skillFile}`);
  }
}

async function lstatIfExists(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
}

// ─── v0.20：附属资源清单扫描 ────────────────────────────────────────
//
// scanSkillResources 在 discover 阶段对每个 project skill 调用一次：递归扫描四个
// 白名单顶层目录下的普通文件，构建不含正文的 SkillResourceEntry 列表。设计目标：
// - 启动开销与文件数量成正比，而不是与总字节数成正比（只 lstat + 读前 2KB 探测描述）；
// - 单个资源非法（symlink、过大、非 UTF-8、路径穿越）只 warn 跳过该资源，不阻塞整个技能；
// - 大小限制按 path 排序后确定性裁剪，保证相同输入得到相同 manifest（缓存友好）。

/** 递归扫描过程中的候选文件（尚未应用大小/数量限制）。 */
interface ResourceCandidate {
  /** 技能目录相对路径，正斜杠分隔。 */
  relativePath: string;
  /** 磁盘绝对路径，供后续 reader/描述探测使用。 */
  absolutePath: string;
  /** lstat 取得的 UTF-8 字节数。 */
  sizeBytes: number;
}

/**
 * 扫描技能目录下的附属资源，构建资源清单条目（不含正文）。
 *
 * @param skillDirectory - 技能目录的绝对路径
 * @param skillName - 技能名，用于 warn 文案定位
 * @param skillMdBytes - SKILL.md 的字节数，计入整包 256KB 上限
 * @returns 已通过校验的资源条目（按 path 排序）和非致命警告
 */
export async function scanSkillResources(
  skillDirectory: string,
  skillName: string,
  skillMdBytes: number,
): Promise<{ entries: SkillResourceEntry[]; warnings: string[] }> {
  const warnings: string[] = [];

  // 顶层杂项普通文件（非 SKILL.md）不会被加载，warn 一次提示作者。
  // 白名单外的顶层目录静默忽略（不 warn），为未来新增资源类别留空间。
  await warnTopLevelMiscFiles(skillDirectory, skillName, warnings);

  // 收集四个白名单目录下的候选文件。缺失目录视为正常（该类资源不存在）。
  const candidates: ResourceCandidate[] = [];
  for (const dirName of Object.keys(RESOURCE_TOP_DIRS)) {
    const dirPath = join(skillDirectory, dirName);
    await collectCandidates(dirPath, dirName, skillName, warnings, candidates);
  }

  // 按 path 排序，保证大小/数量限制的裁剪确定性（缓存友好、可复现）。
  candidates.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const entries: SkillResourceEntry[] = [];
  let packageTotal = skillMdBytes;
  let skippedForCount = 0;
  let skippedForPackage = 0;

  for (const candidate of candidates) {
    // 文件数上限：超过 50 个时按 path 排序取前 50，后续全部跳过。
    if (entries.length >= MAX_RESOURCES_PER_SKILL) {
      skippedForCount++;
      continue;
    }
    // 单文件上限：超过 64KB 直接跳过（截断的模板/示例无用，截断的参考文档断章取义）。
    if (candidate.sizeBytes > MAX_RESOURCE_FILE_BYTES) {
      warnings.push(
        `[skills] ${skillName}: skipped ${candidate.relativePath}: exceeds ${MAX_RESOURCE_FILE_BYTES} bytes`,
      );
      continue;
    }
    // 整包上限：加入该文件后超过 256KB 则停止追加（按 path 排序保证确定性）。
    if (packageTotal + candidate.sizeBytes > MAX_SKILL_PACKAGE_BYTES) {
      skippedForPackage++;
      continue;
    }

    // 读前 2KB 探测描述并做 UTF-8 完整性校验。非 UTF-8（二进制）文件跳过。
    const probe = await readHead(candidate.absolutePath, 2048);
    const probeText = decodeUtf8(probe);
    if (probeText === null) {
      warnings.push(
        `[skills] ${skillName}: skipped ${candidate.relativePath}: not valid UTF-8`,
      );
      continue;
    }

    entries.push({
      path: candidate.relativePath,
      kind: resourceKindForPath(candidate.relativePath),
      sizeBytes: candidate.sizeBytes,
      description: extractResourceDescription(probeText, basename(candidate.relativePath)),
    });
    packageTotal += candidate.sizeBytes;
  }

  if (skippedForCount > 0) {
    warnings.push(
      `[skills] ${skillName}: ${skippedForCount} resource(s) skipped (exceeds ${MAX_RESOURCES_PER_SKILL} file limit)`,
    );
  }
  if (skippedForPackage > 0) {
    warnings.push(
      `[skills] ${skillName}: ${skippedForPackage} resource(s) skipped (exceeds ${MAX_SKILL_PACKAGE_BYTES} byte package limit)`,
    );
  }

  return { entries, warnings };
}

/** 扫描技能根目录，对顶层普通文件（非 SKILL.md）warn 提示不会被加载。 */
async function warnTopLevelMiscFiles(
  skillDirectory: string,
  skillName: string,
  warnings: string[],
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(skillDirectory, { withFileTypes: true, encoding: "utf8" });
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name !== "SKILL.md") {
      warnings.push(
        `[skills] ${skillName}: top-level file "${entry.name}" is not loaded (only SKILL.md and references/templates/examples/scripts/ directories are recognized)`,
      );
    }
  }
}

/**
 * 递归收集一个白名单目录下的所有普通文件。
 *
 * 路径上每一级组件都通过 Dirent 判定符号链接：任何一级是符号链接则该条目被跳过并 warn，
 * 继续扫描其他条目。最终文件额外 lstat 一次，防御 readdir 后被替换为 symlink 的 TOCTOU 情况。
 */
async function collectCandidates(
  dirPath: string,
  relativePrefix: string,
  skillName: string,
  warnings: string[],
  out: ResourceCandidate[],
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true, encoding: "utf8" });
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }

  for (const entry of entries) {
    // 符号链接一律不跟随：中间目录是 symlink 会跳出技能目录，文件是 symlink 可能指向任意位置。
    if (entry.isSymbolicLink()) {
      warnings.push(
        `[skills] ${skillName}: skipped ${relativePrefix}/${entry.name}: symbolic link`,
      );
      continue;
    }
    const fullPath = join(dirPath, entry.name);
    const relPath = `${relativePrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      await collectCandidates(fullPath, relPath, skillName, warnings, out);
    } else if (entry.isFile()) {
      // 对最终文件再 lstat 一次：readdir 的 Dirent 只反映扫描瞬间，这里拿到确切的
      // size 并再次拒绝运行期被替换为 symlink 的文件（深度防御）。
      const info = await lstat(fullPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        warnings.push(
          `[skills] ${skillName}: skipped ${relPath}: not a regular file`,
        );
        continue;
      }
      out.push({ relativePath: relPath, absolutePath: fullPath, sizeBytes: info.size });
    }
    // 其他类型（块设备、socket、FIFO 等）静默忽略。
  }
}

/** 根据资源相对路径的顶层目录名取分类。调用方保证顶层目录在白名单内。 */
function resourceKindForPath(relativePath: string): SkillResourceEntry["kind"] {
  const topDir = relativePath.split("/")[0] as keyof typeof RESOURCE_TOP_DIRS;
  return RESOURCE_TOP_DIRS[topDir];
}

/** 读取文件头部最多 maxBytes 字节，用于描述探测和 UTF-8 校验，不读全文。 */
async function readHead(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** 严格 UTF-8 解码；非法字节序列返回 null（视作二进制文件）。 */
function decodeUtf8(buf: Buffer): string | null {
  try {
    return new TextDecoder("utf8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

/**
 * 从前 2KB 文本提取一行描述。
 *
 * markdown 文件取首个 "# 标题" 作为描述；非 markdown 或无标题时回退到文件名（去扩展名）。
 * 不从 frontmatter 读取--附属文件不一定是 markdown，也不强制 frontmatter 格式。
 */
function extractResourceDescription(probeText: string, fileName: string): string {
  for (const line of probeText.split("\n")) {
    const match = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/);
    if (match) return match[1].trim();
  }
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/** 判断文件系统错误是否为"路径不存在"（ENOENT）。 */
function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
