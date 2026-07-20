/**
 * write_memory 工具。
 *
 * AI 提议写入一条记忆，经用户确认后落盘。采用 two-phase 流程：
 * prepare 校验输入 → 生成预览 → ToolExecutor 过 PermissionGate → commit 写盘。
 *
 * 安全约束：
 * - 默认必须用户 confirm（bypassPermissions 也不放行）
 * - slug 严格校验防止路径穿越
 * - content 大小上限 2KB
 * - 通过 metadata 传递写入结果，不直接引用 runtime 或 UI
 */

import { LoopForgeError } from "../utils/errors.js";
import { validateSlug, validateMemoryType } from "../memory/episodic/slug-validator.js";
import {
  MAX_MEMORY_FILE_SIZE,
  MAX_MEMORY_WHY_SIZE,
  type MemoryType,
} from "../memory/episodic/types.js";
import type { JsonSchema, PreparedToolAction, ToolContext, ToolDefinition, ToolResult } from "./types.js";

export type WriteMemoryInput = {
  /** 记忆分类（user/feedback/project/reference） */
  type: string;
  /** kebab-case 短名，不含路径分隔符 */
  slug: string;
  /** 记忆正文，支持 markdown 格式 */
  content: string;
  /** 为什么值得跨会话记住 */
  why: string;
};

const inputSchema: JsonSchema = {
  type: "object",
  properties: {
    type: {
      type: "string",
      enum: ["user", "feedback", "project", "reference"],
      description:
        "Memory category. user: user preferences/background. feedback: how AI should behave. " +
        "project: project context/decisions. reference: external resource pointers.",
    },
    slug: {
      type: "string",
      description:
        "Short kebab-case identifier (lowercase letters, numbers, hyphens, no path separators).",
    },
    content: {
      type: "string",
      description:
        "Memory content as markdown. Keep it concise (max 2 KB). " +
        "Do NOT include secrets, API keys, code snippets, or current conversation context.",
    },
    why: {
      type: "string",
      description:
        "Brief explanation of why this is worth remembering across sessions and when to refer to it.",
    },
  },
  required: ["type", "slug", "content", "why"],
  additionalProperties: false,
};

export const writeMemoryTool: ToolDefinition<WriteMemoryInput> = {
  name: "write_memory",
  description:
    "Write a persistent memory entry to the project memory store. " +
    "Requires user confirmation. " +
    "Only use when the user explicitly asks to remember something, " +
    "or when you observe an important preference, decision, or reference worth recalling later.\n\n" +
    "What NOT to write:\n" +
    "- Secrets, API keys, tokens, or private URLs\n" +
    "- Large code snippets (file paths and key points are enough)\n" +
    "- Facts that can be derived from the current codebase (use grep, read_file)\n" +
    "- Already well-documented in AGENTS.md / CLAUDE.md\n" +
    "- Temporary, in-progress work (that belongs to the conversation history)",
  inputSchema,
  isReadOnly: false,
  isConcurrencySafe: false,

  async prepare(input: WriteMemoryInput, context: ToolContext): Promise<PreparedToolAction> {
    const parsed = parseWriteMemoryInput(input);
    const { type, slug, content, why } = parsed;

    const relativePath = `.loopforge/memory/${type}/${slug}.md`;
    const preview = createPreview(type, slug, content, why, relativePath);

    return {
      prompt: {
        toolName: "write_memory",
        message: `Save memory to ${relativePath}?`,
        path: relativePath,
        diff: preview,
      },
      metadata: { type, slug, why, path: relativePath },
      async commit(): Promise<ToolResult> {
        const { writeMemoryFile } = await import("../memory/episodic/write.js");
        const result = await writeMemoryFile({
          workspaceRoot: context.workspace.root,
          type,
          slug,
          content,
          why,
        });

        return {
          content: `Memory saved to ${relativePath}.`,
          metadata: {
            kind: "memory_written",
            entry: result.entry,
            created: result.created,
            approvalStatus: "approved" as const,
          },
        };
      },
    };
  },
};

function parseWriteMemoryInput(input: unknown): {
  type: MemoryType;
  slug: string;
  content: string;
  why: string;
} {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new LoopForgeError("write_memory input must be an object.");
  }
  const raw = input as Record<string, unknown>;
  const type = validateMemoryType(raw.type);
  const slug = validateSlug(raw.slug);
  const content = typeof raw.content === "string" ? raw.content.trim() : "";
  const why = typeof raw.why === "string" ? raw.why.trim() : "";

  if (!content) {
    throw new LoopForgeError("Memory content must not be empty.");
  }
  if (!why) {
    throw new LoopForgeError("Memory why must not be empty.");
  }
  if (Buffer.byteLength(why, "utf8") > MAX_MEMORY_WHY_SIZE) {
    throw new LoopForgeError(
      `Memory why must not exceed ${MAX_MEMORY_WHY_SIZE} bytes.`,
    );
  }
  if (Buffer.byteLength(content, "utf8") > MAX_MEMORY_FILE_SIZE) {
    throw new LoopForgeError(
      `Memory content must not exceed ${MAX_MEMORY_FILE_SIZE} bytes.`,
    );
  }

  return { type, slug, content, why };
}

function createPreview(
  type: string,
  slug: string,
  content: string,
  why: string,
  path: string,
): string {
  return [
    `Type: ${type}`,
    `Slug: ${slug}`,
    `Why: ${why}`,
    `Content:`,
    content,
    `---`,
    `Path: ${path}`,
  ].join("\n");
}