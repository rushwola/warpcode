import { WarpcodeError } from "../utils/errors.js";
import { parseScope } from "../references/resolve.js";
import { listReferenceFiles } from "../references/walk.js";
import { MAX_LIST_ENTRIES } from "./limits.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

export type ListFilesInput = {
  path?: string;
  /**
   * v1.2.2：跨根搜索。
   *
   * - "workspace"（缺省）：只列 workspace 内的 path 子目录
   * - "all"：列 workspace + 所有已 attach 的 reference，每个 reference 段以 `@<name>/` 前缀
   * - "reference:<name>"：只列指定 reference 的 path 子目录（无 path 时列该 reference 根）
   *
   * reference 是只读外部目录——典型场景是公司 SDK / 共享规范 / 跨 monorepo 包。
   * model 拿到带前缀的路径后可直接喂给 read_file("@sdk/src/auth.ts")。
   */
  scope?: string;
};

export const listFilesInputSchema: JsonSchema = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description:
        "Directory path to list, relative to the workspace root (or to a reference root when scope=\"reference:<name>\"). Defaults to \".\".",
    },
    scope: {
      type: "string",
      description:
        "Where to list: \"workspace\" (default), \"all\" (workspace + every attached reference), or \"reference:<name>\" (only one reference).",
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
 *
 * v1.2.2 起支持 scope 字段跨 reference 根列出——reference 目录是外部 SDK / 共享规范的
 * 只读快照，模型应能在浏览 workspace 时无缝切换到"看看 sdk 里有什么"。
 */
export const listFilesTool: ToolDefinition<ListFilesInput> = {
  name: "list_files",
  description:
    "List direct children of a directory. By default lists inside the workspace; " +
    "pass scope=\"all\" to also include attached references (read-only external directories), " +
    "or scope=\"reference:<name>\" to list inside a single reference. " +
    "Reference entries are prefixed with \"@<name>/\" and can be passed directly to read_file.",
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
     * scope 解析：未传或 "workspace" → 仅 workspace；"all" → workspace + 所有 reference；
     * "reference:<name>" → 仅指定 reference。解析失败抛 WarpcodeError 让模型立刻看到
     * scope 拼错（比如引用了不存在的 reference 名）。
     */
    const refRoots = context.workspace.getReferenceRoots?.() ?? new Map<string, string>();
    const parsedScope = parseScope(parsed.scope, refRoots);
    if (parsedScope.kind === "invalid") {
      throw new WarpcodeError(`list_files ${parsedScope.reason}`);
    }

    /**
     * 目录读取统一走 Workspace（workspace 模式）或 references/walk.ts（reference 模式），
     * 而不是工具里直接调用 fs.readdir。这样 workspace root 边界、忽略目录策略、路径规范化
     * 都集中在 workspace 层；reference 模式借用同形态的辅助函数。
     */
    const segments: Array<{ label: string; entries: Array<{ name: string; path: string; type: "file" | "directory" }> }> = [];

    if (parsedScope.kind === "workspace" || parsedScope.kind === "all") {
      const entries = await context.workspace.listFiles(parsed.path);
      const sorted = [...entries].sort(compareEntries);
      segments.push({ label: "workspace", entries: sorted });
    }

    if (parsedScope.kind === "all") {
      for (const [refName, absDir] of refRoots) {
        if (!absDir) continue;
        const entries = await listReferenceFiles(absDir, refName, parsed.path);
        entries.sort(compareEntries);
        segments.push({ label: `@${refName}`, entries });
      }
    } else if (parsedScope.kind === "reference") {
      const absDir = refRoots.get(parsedScope.refName);
      if (!absDir) {
        // parseScope 已经校验过 knownRefs——理论上到这里一定有值；defensive 兜底。
        throw new WarpcodeError(`reference "${parsedScope.refName}" is not available (absDir missing)`);
      }
      const entries = await listReferenceFiles(absDir, parsedScope.refName, parsed.path);
      entries.sort(compareEntries);
      segments.push({ label: `@${parsedScope.refName}`, entries });
    }

    /**
     * 多段输出格式：每段一行小标题（"workspace" 或 "@<name>"）+ 该段条目。
     * 这样模型能一眼区分"workspace 目录"和"reference 目录"，也方便直接把
     * "@sdk/src/auth.ts" 这种路径喂回 read_file。
     */
    const lines: string[] = [];
    let totalEntries = 0;
    let anyTruncated = false;

    for (const segment of segments) {
      if (segments.length > 1) {
        lines.push(`# ${segment.label}`);
      }
      const visible = segment.entries.slice(0, MAX_LIST_ENTRIES);
      const truncated = segment.entries.length > MAX_LIST_ENTRIES;
      if (truncated) anyTruncated = true;
      totalEntries += segment.entries.length;
      for (const entry of visible) {
        const marker = entry.type === "directory" ? "dir" : "file";
        lines.push(`[${marker}] ${entry.path}`);
      }
      if (truncated) {
        lines.push(`(truncated: showing first ${MAX_LIST_ENTRIES} entries of ${segment.entries.length})`);
      }
    }

    /**
     * 截断提示：当存在任何一段被截断时，给模型一个全局提示（不只是某一段），
     * 让它意识到要用 glob/grep 进一步精确查找，而不是反复 list 不同子目录碰运气。
     *
     * 保持 "Result truncated:" 前缀与 v0.3 一致（既有测试断言依赖该前缀），
     * 单段（workspace only）和多段（scope="all" / "reference:<n>"）文案略作区分。
     */
    if (anyTruncated) {
      if (segments.length === 1) {
        lines.unshift(`Result truncated: showing first ${MAX_LIST_ENTRIES} entries of ${totalEntries}.`);
      } else {
        lines.unshift(
          `Result truncated: at least one scope segment exceeded ${MAX_LIST_ENTRIES} entries; ` +
          `refine with narrower path or use glob.`,
        );
      }
    }

    const empty = totalEntries === 0;
    return {
      content: empty ? "Directory is empty (in selected scope)." : lines.join("\n"),
      /**
       * metadata 供 harness 调试、session log 和后续 context manager 使用；模型真正看到的是
       * content，因此截断信息同时也会写入 content 第一行。
       */
      metadata: {
        path: parsed.path,
        scope: parsedScope.kind === "reference" ? `reference:${parsedScope.refName}` : parsedScope.kind,
        segmentCount: segments.length,
        entryCount: totalEntries,
        truncated: anyTruncated,
      },
    };
  },
};

function parseListFilesInput(input: ListFilesInput): { path: string; scope?: string } {
  if (input.path !== undefined && (typeof input.path !== "string" || input.path.trim() === "")) {
    throw new WarpcodeError("list_files path must be a non-empty string when provided.");
  }
  if (input.scope !== undefined && (typeof input.scope !== "string" || input.scope.trim() === "")) {
    throw new WarpcodeError("list_files scope must be a non-empty string when provided.");
  }

  return {
    path: input.path ?? ".",
    scope: input.scope?.trim(),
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
