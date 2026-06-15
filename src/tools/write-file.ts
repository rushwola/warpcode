import { LoopForgeError } from "../utils/errors.js";
import { hashContent } from "./read-tracker.js";
import { renderUnifiedDiff } from "./diff.js";
import type { ApprovalStatus, JsonSchema, ToolContext, ToolDefinition, ToolResult } from "./types.js";

/**
 * write_file 工具的输入类型。
 *
 * write_file 接收的是“完整文件内容”，因此它适合创建新文件，或在确实需要时整体覆盖文件。
 * 对已有文件的普通小修改，应优先使用 edit_file，避免模型整文件重写带来更大的误改风险。
 */
export type WriteFileInput = {
  /** 要写入的文件路径，必须位于 workspace root 内。 */
  path: string;

  /** 准备写入文件的完整文本内容。 */
  content: string;
};

/**
 * 暴露给模型的 write_file 输入 schema。
 *
 * 这份 schema 只描述模型应该如何组织 tool input；真正的安全边界仍然在运行时校验、
 * read-before-write、staleness check、diff preview、用户确认和 Workspace path safety 中。
 */
export const writeFileInputSchema: JsonSchema = {
  type: "object",
  properties: {
    /** 要写入的目标文件路径，提示模型使用 workspace 相对路径。 */
    path: {
      type: "string",
      description: "File path to write, relative to the workspace root.",
    },

    /** 完整文件内容；不是 patch，也不是增量片段。 */
    content: {
      type: "string",
      description: "Complete file content to write.",
    },
  },
  /** 写文件必须同时知道目标路径和完整内容。 */
  required: ["path", "content"],
  /** 禁止额外字段，避免模型把 append、mode、mkdir 等 v0.4 未实现语义塞进输入里。 */
  additionalProperties: false,
};

/**
 * 创建新文件或整体覆盖文件的写入工具。
 *
 * 对已有文件，write_file 也必须遵守 read-before-write 和 staleness check；对新文件，
 * 可以不要求 read snapshot，但仍然必须展示 diff 并得到用户确认。
 */
export const writeFileTool: ToolDefinition<WriteFileInput> = {
  name: "write_file",
  description: "Create or overwrite a workspace text file after showing a diff and receiving user approval.",
  inputSchema: writeFileInputSchema,
  /** write_file 会创建或覆盖文件，因此必须标记为非只读工具。 */
  isReadOnly: false,
  /**
   * 写入工具不能安全并发执行。
   *
   * 两个 write_file 同时写同一路径时会产生覆盖竞争；即使路径不同，后续权限系统也应该把
   * 写入类工具当作有副作用操作串行或确认执行。
   */
  isConcurrencySafe: false,

  async run(input, context): Promise<ToolResult> {
    /**
     * 第一步：校验模型输入。
     *
     * schema 只告诉模型参数形状，不能替代运行时校验；这里确保 path 非空、content 是字符串。
     */
    const parsed = parseWriteFileInput(input);

    /**
     * 第二步：尝试读取目标文件。
     *
     * 如果文件存在，后续要走覆盖已有文件的安全流程；如果不存在，则按新建文件处理。
     */
    const existingFile = await tryReadExistingFile(parsed.path, context);
    const created = existingFile === undefined;

    /**
     * 已有文件如果过大导致 read_file 会截断，就不能安全整体覆盖。
     *
     * 因为模型没有完整看过文件内容，也无法形成可信的 read snapshot。
     */
    if (existingFile && existingFile.truncated) {
      return createWriteError(parsed.path, created, "Existing file is too large to overwrite safely because read_file would be truncated.");
    }

    if (existingFile) {
      /**
       * 覆盖已有文件前必须先完整 read_file。
       *
       * 没有 snapshot 说明模型可能没有看过当前文件内容，不能直接用 write_file 覆盖。
       */
      const snapshot = context.readTracker.getSnapshot(parsed.path);

      if (!snapshot) {
        return createWriteError(parsed.path, created, "Existing file must be read with read_file before write_file can overwrite it.");
      }

      /**
       * staleness check：确认磁盘上的文件仍然是模型上次 read_file 看到的版本。
       *
       * 如果 hash 不一致，说明用户或其他进程改过文件。此时拒绝覆盖，避免写回旧上下文生成的内容。
       */
      if (hashContent(existingFile.content) !== snapshot.contentHash) {
        return createWriteError(parsed.path, created, "File changed since it was last read. Please read the file again before writing.");
      }
    }

    /**
     * 第三步：生成写入前预览所需的旧内容、新内容和大小信息。
     *
     * 新建文件时旧内容视为空字符串；覆盖文件时旧内容来自当前磁盘文件。
     */
    const oldContent = existingFile?.content ?? "";
    const oldSizeBytes = existingFile?.sizeBytes;
    const newSizeBytes = byteLength(parsed.content);

    /**
     * 第四步：生成 diff preview。
     *
     * 这里还没有写入磁盘，只是把“将要写入的完整内容”和旧内容做对比，供用户确认。
     */
    const diff = renderUnifiedDiff({
      path: parsed.path,
      oldContent,
      newContent: parsed.content,
    });

    /**
     * 第五步：请求用户确认。
     *
     * v0.4 只实现最小写入确认，不实现完整 Permission Policy；用户拒绝时必须保证文件不变。
     */
    const approval = await context.requestApproval({
      toolName: "write_file",
      path: parsed.path,
      diff,
    });

    if (approval.status === "rejected") {
      return {
        content: `User rejected the write to ${parsed.path}.`,
        isError: true,
        metadata: createMetadata(parsed.path, created, oldSizeBytes, newSizeBytes, "rejected"),
      };
    }

    /**
     * 第六步：用户批准后才真正写入文件。
     *
     * 最终落盘仍然走 Workspace，确保 path safety 和目录拒绝逻辑始终集中在文件系统边界层。
     */
    const written = await context.workspace.writeFile(parsed.path, parsed.content);

    /**
     * 写入成功后刷新 snapshot，便于同一 session 后续继续编辑该文件。 */
    context.readTracker.updateAfterWrite(written.path, parsed.content, written.sizeBytes);

    return {
      content: [`Wrote file ${written.path}.`, diff].join("\n"),
      metadata: createMetadata(written.path, created, oldSizeBytes, written.sizeBytes, "approved"),
    };
  },
};

/** 校验 write_file 的模型输入，并把错误统一转换为清晰的工具错误。 */
function parseWriteFileInput(input: WriteFileInput): WriteFileInput {
  if (typeof input.path !== "string" || input.path.trim() === "") {
    throw new LoopForgeError("write_file requires a non-empty string path.");
  }

  if (typeof input.content !== "string") {
    throw new LoopForgeError("write_file requires a string content.");
  }

  return input;
}

/**
 * 尝试读取已有文件。
 *
 * ENOENT 表示目标不存在，是 write_file 新建文件的正常路径；其他错误例如权限问题、目标是目录
 * 或路径越界都应该继续抛出，由 ToolExecutor 统一包装成 error tool_result。
 */
async function tryReadExistingFile(
  path: string,
  context: ToolContext,
): Promise<{ content: string; sizeBytes: number; truncated: boolean } | undefined> {
  try {
    return await context.workspace.readFileWithMeta(path);
  } catch (error) {
    if (isNotFoundError(error)) {
      return undefined;
    }

    throw error;
  }
}

/** 创建尚未进入用户确认阶段的写入错误结果。 */
function createWriteError(path: string, created: boolean, content: string): ToolResult {
  return {
    content,
    isError: true,
    metadata: createMetadata(path, created, undefined, undefined, "not_requested"),
  };
}

/**
 * 构造 write_file 的结构化 metadata。
 *
 * content 是给模型看的文本结果；metadata 则供 session log、调试、UI 和后续 context manager 使用。
 */
function createMetadata(
  path: string,
  created: boolean,
  oldSizeBytes: number | undefined,
  newSizeBytes: number | undefined,
  approvalStatus: ApprovalStatus,
): Record<string, unknown> {
  return {
    path,
    created,
    oldSizeBytes,
    newSizeBytes,
    approvalStatus,
  };
}

/** 计算 UTF-8 文本的字节数，用于 metadata 和 diff 前后的大小展示。 */
function byteLength(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

/** 判断未知异常是否是 Node.js 文件不存在错误。 */
function isNotFoundError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}
