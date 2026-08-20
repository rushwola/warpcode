/**
 * find_file：模糊文件名查找工具（v1.2 第 2 层）。
 *
 * 与 glob/list_files 的区别：
 *  - glob 需要模型给出确切的 glob 模式（如 src/auth 下所有 .ts 文件），适合"我知道路径长什么样"；
 *  - find_file 接受一个不完整的、可能乱序的查询字符串（"auth service"），用 fzf/nucleo
 *    风格的模糊匹配 + frecency + mtime 排序，适合"我只记得文件名的几个字母"。
 *
 * 工具本身不持有索引：它通过 businessContext.projectIndex（由 bootstrap 注入的
 * ProjectIndexService 窄接口）查询。frecency 的"选中回写"不在工具内做——runtime 订阅
 * toolCall/toolResult 统一记录，让工具保持纯查询语义。
 */
import { WarpcodeError } from "../utils/errors.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

export type FindFileInput = {
  /** 模糊查询串（不区分大小写，含大写时自动切为大小写敏感）。空串返回最近/顶层文件。 */
  query: string;
  /** 返回数量，默认 20，硬上限 100。 */
  limit?: number;
  /** 仅返回该扩展名的文件，如 "ts" 或 ".ts"。 */
  extension?: string;
  /** 仅返回该目录（相对 workspace root）下的路径，如 "src/auth"。 */
  directory?: string;
  /** 是否包含目录条目（默认 false，只返回文件）。 */
  includeDirectories?: boolean;
};

export const findFileInputSchema: JsonSchema = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description:
        "Fuzzy filename query (e.g. \"authsvc\" matches src/auth/service.ts). " +
        "Case-insensitive unless it contains uppercase letters. Empty returns recent files.",
    },
    limit: {
      type: "number",
      description: "Maximum number of results (default 20, hard cap 100).",
    },
    extension: {
      type: "string",
      description: "Filter by file extension, with or without leading dot (e.g. \"ts\" or \".ts\").",
    },
    directory: {
      type: "string",
      description: "Restrict to paths under this workspace-relative directory (e.g. \"src/auth\").",
    },
    includeDirectories: {
      type: "boolean",
      description: "Include directory entries in results (default false).",
    },
  },
  required: ["query"],
  additionalProperties: false,
};

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export const findFileTool: ToolDefinition<FindFileInput> = {
  name: "find_file",
  description:
    "Fuzzy-find files by name (fzf-style). Use when you remember parts of a filename but not " +
    "the exact path; results are ranked by match quality, recency and modification time. " +
    "Prefer this over glob for vague filename queries.",
  inputSchema: findFileInputSchema,
  isReadOnly: true,
  isConcurrencySafe: true,

  async run(input, context): Promise<ToolResult> {
    const parsed = parseFindFileInput(input);

    if (!context.projectIndex) {
      // 正常不会发生：projectIndex 关闭时工具不注册。保留防御性报错以便调试装配问题。
      throw new WarpcodeError("find_file is unavailable because project indexing is disabled.");
    }

    const result = context.projectIndex.search(parsed.query, {
      limit: parsed.limit,
      extension: parsed.extension,
      directory: parsed.directory,
      includeDirectories: parsed.includeDirectories,
    });

    const lines = result.results.map((r) => r.path);
    const content = lines.length > 0 ? lines.join("\n") : "No matching files found.";

    const notes: string[] = [];
    if (result.partial) {
      notes.push(
        `Index is still building (${result.readyCount}/${result.totalCount} files ready); results may be incomplete.`,
      );
    }

    return {
      content: notes.length > 0 ? `${content}\n${notes.join("\n")}` : content,
      metadata: {
        query: parsed.query,
        matchCount: result.results.length,
        partial: result.partial,
        readyCount: result.readyCount,
        totalEstimate: result.totalCount,
        // v1.2：命中路径清单，供 runtime 在 afterToolCall 做 frecency 曝光回写（recordSearch）。
        // 不依赖解析 content 文本，语义更稳。
        paths: lines,
      },
    };
  },
};

/** 校验并归一化模型输入（与其他工具同款防御式解析）。 */
function parseFindFileInput(input: FindFileInput): {
  query: string;
  limit: number;
  extension?: string;
  directory?: string;
  includeDirectories: boolean;
} {
  if (typeof input.query !== "string") {
    throw new WarpcodeError("find_file requires a string query.");
  }

  let limit = DEFAULT_LIMIT;
  if (input.limit !== undefined) {
    if (typeof input.limit !== "number" || !Number.isFinite(input.limit) || input.limit <= 0) {
      throw new WarpcodeError("find_file limit must be a positive number when provided.");
    }
    limit = Math.min(Math.floor(input.limit), MAX_LIMIT);
  }

  if (input.extension !== undefined && (typeof input.extension !== "string" || input.extension.trim() === "")) {
    throw new WarpcodeError("find_file extension must be a non-empty string when provided.");
  }
  if (input.directory !== undefined && (typeof input.directory !== "string" || input.directory.trim() === "")) {
    throw new WarpcodeError("find_file directory must be a non-empty string when provided.");
  }

  return {
    query: input.query,
    limit,
    extension: input.extension?.trim(),
    directory: input.directory?.trim(),
    includeDirectories: input.includeDirectories === true,
  };
}
