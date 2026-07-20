/**
 * Memory type / slug 输入校验。
 *
 * slug 最终进入文件路径，必须使用严格白名单防止路径穿越。
 */

import { LoopForgeError } from "../../utils/errors.js";
import type { MemoryType } from "./types.js";

/** v0.12 支持的全部记忆类型。 */
export const VALID_MEMORY_TYPES: readonly MemoryType[] = [
  "user",
  "feedback",
  "project",
  "reference",
] as const;

/**
 * 校验并返回合法的 kebab-case slug。
 *
 * 安全规则：
 * - 长度 1-100
 * - 只允许小写字母、数字和连字符
 * - 通过白名单天然拒绝 `..`、`/`、`\\`、空格和其他路径字符
 */
export function validateSlug(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new LoopForgeError("Memory slug must be a string.");
  }

  const slug = raw.trim();
  if (slug.length === 0) {
    throw new LoopForgeError("Memory slug must not be empty.");
  }
  if (slug.length > 100) {
    throw new LoopForgeError("Memory slug must not exceed 100 characters.");
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new LoopForgeError(
      "Memory slug must be kebab-case using lowercase letters, numbers, and single hyphens only. Path separators and dots are not allowed.",
    );
  }

  return slug;
}

/** 校验并返回四分类之一。 */
export function validateMemoryType(raw: unknown): MemoryType {
  if (
    typeof raw !== "string" ||
    !VALID_MEMORY_TYPES.includes(raw as MemoryType)
  ) {
    throw new LoopForgeError(
      `Memory type must be one of: ${VALID_MEMORY_TYPES.join(", ")}.`,
    );
  }
  return raw as MemoryType;
}
