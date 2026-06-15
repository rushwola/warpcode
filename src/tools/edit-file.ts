import { LoopForgeError } from "../utils/errors.js";
import { hashContent } from "./read-tracker.js";
import { renderUnifiedDiff } from "./diff.js";
import type { ApprovalStatus, JsonSchema, ToolDefinition, ToolResult } from "./types.js";

/**
 * edit_file 工具的输入类型。
 *
 * 这个工具只做“精确字符串替换”：模型必须提供文件里真实存在的 oldString，以及要替换成的
 * newString。相比让模型直接提交 patch，这种输入更容易做唯一性检查、diff preview 和用户确认。
 */
export type EditFileInput = {
  /** 要编辑的文件路径，必须是 workspace root 内的相对路径或安全的内部绝对路径。 */
  path: string;

  /**
   * 要被替换的原始文本。
   *
   * v0.4 要求它非空，并且在当前文件内容中精确出现一次，避免模型误改多个位置。
   */
  oldString: string;

  /** 替换后的新文本，可以是单行，也可以是多行。 */
  newString: string;
};

/**
 * 暴露给模型的 edit_file 输入 schema。
 *
 * 这份 schema 只负责告诉模型应该传哪些字段，以及字段的大致语义。它不是完整的安全边界：
 * 模型参数仍然需要在 parseEditFileInput 中做运行时校验，文件路径和写入安全也仍然由
 * Workspace、ReadTracker 和 approval 流程共同保证。
 */
export const editFileInputSchema: JsonSchema = {
  type: "object",
  properties: {
    /** 要编辑的目标文件路径，提示模型优先使用 workspace 相对路径。 */
    path: {
      type: "string",
      description: "File path to edit, relative to the workspace root.",
    },

    /** 要替换的精确原文，schema description 会提示模型必须提供唯一匹配片段。 */
    oldString: {
      type: "string",
      description: "Exact text to replace. Must appear exactly once in the file.",
    },

    /** 替换后的文本内容。 */
    newString: {
      type: "string",
      description: "Replacement text.",
    },
  },
  /** 三个字段缺一不可，否则工具无法判断目标文件、定位旧文本或生成新内容。 */
  required: ["path", "oldString", "newString"],
  /** 禁止模型传入额外字段，避免工具语义在早期阶段变得含糊。 */
  additionalProperties: false,
};

/**
 * 对已有文件执行精确字符串替换的写入工具。
 *
 * edit_file 是 v0.4 的首选修改工具：它要求模型先 read_file，再用文件中真实存在且唯一的
 * oldString 做局部替换。真正落盘前会展示 diff 并请求用户确认。
 */
export const editFileTool: ToolDefinition<EditFileInput> = {
  name: "edit_file",
  description: "Edit an existing workspace file by replacing one exact string with another after user approval.",
  inputSchema: editFileInputSchema,
  /** edit_file 会修改工作区文件，因此必须标记为非只读工具。 */
  isReadOnly: false,
  /**
   * 写入工具不能安全并发执行。
   *
   * 两个 edit_file 同时修改同一文件时，即使都有 snapshot，也可能产生写入顺序竞争；后续
   * 权限 / 调度系统可以基于这个标记避免并发执行写入工具。
   */
  isConcurrencySafe: false,

  async run(input, context): Promise<ToolResult> {
    /**
     * 第一步：校验模型输入。
     *
     * ToolExecutor 只保证 input 是普通对象，具体字段是否为非空字符串、oldString 和
     * newString 是否不同，仍然必须由工具自己检查。
     */
    const parsed = parseEditFileInput(input);

    /**
     * 第二步：检查 read-before-write 约束。
     *
     * edit_file 只能修改当前 session 中已经完整 read_file 过的文件。没有 snapshot 说明模型
     * 可能在盲写，因此直接拒绝，不进入 diff 或用户确认阶段。
     */
    const snapshot = context.readTracker.getSnapshot(parsed.path);

    if (!snapshot) {
      return createEditError(parsed.path, "File must be read with read_file before edit_file can modify it.");
    }

    /**
     * 第三步：重新读取当前磁盘内容。
     *
     * 这里不复用 snapshot 中的旧内容，因为 snapshot 只保存 hash 和元信息；重新读取可以拿到
     * 最新文件内容，用于 staleness check、oldString 唯一性检查和生成新内容。
     */
    const currentFile = await context.workspace.readFileWithMeta(parsed.path);

    if (currentFile.truncated) {
      return createEditError(parsed.path, "File is too large to edit safely because read_file would be truncated.");
    }

    /**
     * 第四步：staleness check。
     *
     * 如果当前文件 hash 和最近一次 read_file 记录的 hash 不一致，说明文件已被用户或其他进程
     * 改过。继续写入会覆盖模型没看过的新内容，所以要求模型重新读取。
     */
    if (hashContent(currentFile.content) !== snapshot.contentHash) {
      return createEditError(parsed.path, "File changed since it was last read. Please read the file again before editing.");
    }

    /**
     * 第五步：确保 oldString 是唯一定位点。
     *
     * 0 次表示模型给出的原文不在文件中；多次表示替换目标不明确。两种情况都不能安全编辑。
     */
    const occurrenceCount = countOccurrences(currentFile.content, parsed.oldString);

    if (occurrenceCount === 0) {
      return createEditError(parsed.path, "oldString was not found in the file.");
    }

    if (occurrenceCount > 1) {
      return createEditError(parsed.path, "oldString appears multiple times. Provide a more specific string.");
    }

    /**
     * 第六步：生成新文件内容和 diff preview。
     *
     * 此时还没有写入磁盘，只是在内存中计算候选结果，并把 diff 交给用户确认。
     */
    const newContent = currentFile.content.replace(parsed.oldString, parsed.newString);
    const diff = renderUnifiedDiff({
      path: parsed.path,
      oldContent: currentFile.content,
      newContent,
    });

    /**
     * 第七步：请求用户确认。
     *
     * v0.4 只实现最小确认，不实现完整 Permission Policy；用户拒绝时必须保证文件不变。
     */
    const approval = await context.requestApproval({
      toolName: "edit_file",
      path: parsed.path,
      diff,
    });

    if (approval.status === "rejected") {
      return {
        content: `User rejected the edit to ${parsed.path}.`,
        isError: true,
        metadata: createMetadata(parsed.path, currentFile.sizeBytes, byteLength(newContent), "rejected"),
      };
    }

    /**
     * 第八步：用户批准后才真正写入文件。
     *
     * 写入仍然通过 Workspace，确保最终落盘动作继续受 workspace root 边界保护。
     */
    const written = await context.workspace.writeFile(parsed.path, newContent);

    /**
     * 写入成功后刷新 snapshot。
     *
     * 这样同一 session 中可以继续基于最新内容编辑同一文件，而不必每次写入后都强制重新读取。
     */
    context.readTracker.updateAfterWrite(written.path, newContent, written.sizeBytes);

    return {
      content: [`Applied edit to ${written.path}.`, diff].join("\n"),
      metadata: createMetadata(written.path, currentFile.sizeBytes, written.sizeBytes, "approved"),
    };
  },
};

function parseEditFileInput(input: EditFileInput): EditFileInput {
  if (typeof input.path !== "string" || input.path.trim() === "") {
    throw new LoopForgeError("edit_file requires a non-empty string path.");
  }

  if (typeof input.oldString !== "string" || input.oldString === "") {
    throw new LoopForgeError("edit_file requires a non-empty oldString.");
  }

  if (typeof input.newString !== "string") {
    throw new LoopForgeError("edit_file requires a string newString.");
  }

  if (input.oldString === input.newString) {
    throw new LoopForgeError("edit_file oldString and newString must be different.");
  }

  return input;
}

function createEditError(path: string, content: string): ToolResult {
  return {
    content,
    isError: true,
    metadata: createMetadata(path, undefined, undefined, "not_requested"),
  };
}

function createMetadata(
  path: string,
  oldSizeBytes: number | undefined,
  newSizeBytes: number | undefined,
  approvalStatus: ApprovalStatus,
): Record<string, unknown> {
  return {
    path,
    oldSizeBytes,
    newSizeBytes,
    approvalStatus,
  };
}

function countOccurrences(content: string, search: string): number {
  let count = 0;
  let index = 0;

  while (true) {
    const nextIndex = content.indexOf(search, index);

    if (nextIndex === -1) {
      return count;
    }

    count += 1;
    index = nextIndex + search.length;
  }
}

function byteLength(content: string): number {
  return Buffer.byteLength(content, "utf8");
}
