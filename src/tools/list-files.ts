import { LoopForgeError } from "../utils/errors.js";
import { MAX_LIST_ENTRIES } from "./limits.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

export type ListFilesInput = {
  path?: string;
};

export const listFilesInputSchema: JsonSchema = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Directory path to list, relative to the workspace root. Defaults to the workspace root.",
    },
  },
  required: [],
  additionalProperties: false,
};

/**
 * 列出 workspace 内目录的直接子项。
 *
 * list_files 是模型进行项目探索时的第一层“看目录”能力。它不递归，避免一次工具调用把
 * 整个仓库树塞进上下文；需要跨目录查找文件时，应让模型使用 glob。
 */
export const listFilesTool: ToolDefinition<ListFilesInput> = {
  name: "list_files",
  description: "List direct children of a directory in the current workspace.",
  inputSchema: listFilesInputSchema,
  isReadOnly: true,
  isConcurrencySafe: true,

  async run(input, context): Promise<ToolResult> {
    /**
     * list_files 的 path 是可选参数：模型可以不传 path 来查看 workspace root。
     * 这里仍然先做运行时校验，因为模型生成的 input 可能缺字段、传空字符串或传错类型。
     */
    const parsed = parseListFilesInput(input);

    /**
     * 目录读取统一走 Workspace，而不是在工具里直接调用 fs.readdir。
     *
     * 这样 workspace root 边界、忽略目录策略、路径规范化都集中在 workspace 层，工具只负责
     * “把目录项整理成模型好读的输出”。
     */
    const entries = await context.workspace.listFiles(parsed.path);

    /**
     * 排序不是功能必需，但能让工具输出稳定：目录优先、同类型按名称排序。
     * 稳定输出既方便模型阅读，也让测试不会受文件系统返回顺序影响。
     */
    const sortedEntries = [...entries].sort(compareEntries);

    /**
     * list_files 只展示前 MAX_LIST_ENTRIES 项。
     *
     * 大目录常见于仓库根目录或生成物目录，如果一次性返回全部内容，会快速污染模型上下文。
     * 截断后仍保留 entryCount，让模型知道目录实际更大，可以继续用 glob/grep 精确查找。
     */
    const visibleEntries = sortedEntries.slice(0, MAX_LIST_ENTRIES);
    const truncated = sortedEntries.length > MAX_LIST_ENTRIES;

    /**
     * 用紧凑的单行文本表示目录项。
     *
     * `[dir]` / `[file]` 比 JSON 更省 token，也足够让模型判断下一步应继续 list_files、glob，
     * 还是 read_file 某个具体文件。
     */
    const lines = visibleEntries.map((entry) => {
      const marker = entry.type === "directory" ? "dir" : "file";
      return `[${marker}] ${entry.path}`;
    });

    if (truncated) {
      lines.unshift(`Result truncated: showing first ${MAX_LIST_ENTRIES} entries of ${sortedEntries.length}.`);
    }

    return {
      content: lines.length > 0 ? lines.join("\n") : "Directory is empty.",
      /**
       * metadata 供 harness 调试、session log 和后续 context manager 使用；模型真正看到的是
       * content，因此截断信息同时也会写入 content 第一行。
       */
      metadata: {
        path: parsed.path,
        entryCount: sortedEntries.length,
        truncated,
      },
    };
  },
};

function parseListFilesInput(input: ListFilesInput): Required<ListFilesInput> {
  if (input.path !== undefined && (typeof input.path !== "string" || input.path.trim() === "")) {
    throw new LoopForgeError("list_files path must be a non-empty string when provided.");
  }

  return {
    path: input.path ?? ".",
  };
}

function compareEntries(
  left: { name: string; type: "file" | "directory" },
  right: { name: string; type: "file" | "directory" },
): number {
  if (left.type !== right.type) {
    return left.type === "directory" ? -1 : 1;
  }

  return left.name.localeCompare(right.name);
}
