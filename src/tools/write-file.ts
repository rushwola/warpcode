import { WarpcodeError } from "../utils/errors.js";
import { renderUnifiedDiff } from "./diff.js";
import { invokeOnFileWritten } from "./file-written.js";
import { hashContent } from "./read-tracker.js";
import type { ApprovalStatus, FileWrittenHandler, JsonSchema, PreparedToolAction, ToolContext, ToolDefinition, ToolResult } from "./types.js";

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

type ExistingFile = {
  content: string;
  sizeBytes: number;
  truncated: boolean;
};

type PreparedWriteTarget = {
  created: boolean;
  oldContent: string;
  oldSizeBytes?: number;
  preparedHash?: string;
};

type WritePreview = {
  diff: string;
  newSizeBytes: number;
};

/**
 * 创建新文件或整体覆盖文件的写入工具。
 *
 * v0.5 起，write_file 采用 two-phase 结构：prepare 阶段只生成候选内容和 diff preview，
 * commit 阶段才真正写入文件。用户确认由 ToolExecutor 在两个阶段之间统一处理。
 *
 * v1.1 改为工厂：可选注入 onFileWritten，在落盘后触发 LSP 诊断等副作用。未注入时
 * 行为与旧静态单例一致（LSP 关闭即不传回调）。
 */
export function createWriteFileTool(options: { onFileWritten?: FileWrittenHandler } = {}): ToolDefinition<WriteFileInput> {
  return {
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

    async prepare(input, context): Promise<PreparedToolAction> {
      /**
       * prepare 阶段只负责生成可确认的写入动作，不直接写入磁盘。
       * 真正的 workspace.writeFile 被封装在 commit 中，由 ToolExecutor 在权限通过后调用。
       */
      /** 第一步：把模型输入校验并归一化成工具内部可安全使用的结构。 */
      const parsed = parseWriteFileInput(input);

      /**
       * 第二步：准备写入目标。
       *
       * 这里会判断目标是新文件还是已有文件；如果是已有文件，还会检查 read snapshot 和
       * staleness，确保模型没有基于过期内容覆盖用户修改。
       */
      const target = await prepareWriteTarget(parsed.path, context);

      /**
       * 第三步：基于旧内容和新内容生成 diff preview。
       *
       * preview 只是给用户确认用，此时还没有写入磁盘。
       */
      const preview = createWritePreview(parsed, target);

      return {
        /**
         * prompt 是给 PermissionGate 和用户交互层看的确认材料。
         *
         * ToolExecutor 会用它决定是否需要询问用户；CLI / TUI / IDE 可以用其中的 path 和 diff
         * 渲染确认界面。
         */
        prompt: {
          toolName: "write_file",
          message: `Approve write to ${parsed.path}?`,
          path: parsed.path,
          diff: preview.diff,
        },
        /**
         * prepare 阶段还没有请求确认，所以 approvalStatus 记录为 not_requested。
         */
        metadata: createMetadata(
          parsed.path,
          target.created,
          target.oldSizeBytes,
          preview.newSizeBytes,
          "not_requested",
        ),
        commit() {
          return commitWriteFile(parsed, target, preview, context, options.onFileWritten);
        },
      };
    },
  };
}

/** 无副作用钩子的默认单例，供测试和未启用 LSP 的场景复用。 */
export const writeFileTool = createWriteFileTool();

/** 校验 write_file 的模型输入，并把错误统一转换为清晰的工具错误。 */
function parseWriteFileInput(input: WriteFileInput): WriteFileInput {
  if (typeof input.path !== "string" || input.path.trim() === "") {
    throw new WarpcodeError("write_file requires a non-empty string path.");
  }

  if (typeof input.content !== "string") {
    throw new WarpcodeError("write_file requires a string content.");
  }

  return input;
}

async function prepareWriteTarget(path: string, context: ToolContext): Promise<PreparedWriteTarget> {
  /**
   * 先尝试读取目标文件，用来区分“新建文件”和“覆盖已有文件”。
   *
   * write_file 对这两类场景的安全要求不同：新建文件不需要 read snapshot；覆盖已有文件必须
   * 确认模型已经完整读过旧文件，并且旧文件在 read 后没有变化。
   */
  const existingFile = await tryReadExistingFile(path, context);

  if (!existingFile) {
    return {
      created: true,
      oldContent: "",
    };
  }

  assertExistingFileCanBeOverwritten(path, existingFile, context);

  return {
    created: false,
    oldContent: existingFile.content,
    oldSizeBytes: existingFile.sizeBytes,
    preparedHash: hashContent(existingFile.content),
  };
}

function assertExistingFileCanBeOverwritten(
  path: string,
  existingFile: ExistingFile,
  context: ToolContext,
): void {
  /**
   * 如果已有文件太大而只能截断读取，就不能安全覆盖。
   *
   * 因为模型没有看过完整旧内容，diff preview 也不能代表完整文件变化。
   */
  if (existingFile.truncated) {
    throw new WarpcodeError("Existing file is too large to overwrite safely because read_file would be truncated.");
  }

  /** 覆盖已有文件前，必须能找到当前 session 中完整 read_file 产生的快照。 */
  const snapshot = context.readTracker.getSnapshot(path);

  if (!snapshot) {
    throw new WarpcodeError("Existing file must be read with read_file before write_file can overwrite it.");
  }

  /**
   * 第一次 staleness check：确认当前磁盘内容仍然是模型上次 read_file 看到的版本。
   */
  if (hashContent(existingFile.content) !== snapshot.contentHash) {
    throw new WarpcodeError("File changed since it was last read. Please read the file again before writing.");
  }
}

function createWritePreview(input: WriteFileInput, target: PreparedWriteTarget): WritePreview {
  /**
   * 生成 diff preview 所需的新旧内容和大小信息。
   *
   * 新建文件的旧内容视为空字符串；覆盖已有文件时，旧内容来自刚刚读取到的磁盘文件。
   */
  return {
    diff: renderUnifiedDiff({
      path: input.path,
      oldContent: target.oldContent,
      newContent: input.content,
    }),
    newSizeBytes: byteLength(input.content),
  };
}

async function commitWriteFile(
  input: WriteFileInput,
  target: PreparedWriteTarget,
  preview: WritePreview,
  context: ToolContext,
  onFileWritten?: FileWrittenHandler,
): Promise<ToolResult> {
  const staleResult = await checkStaleBeforeCommit(input.path, target, preview);

  if (staleResult) {
    return staleResult;
  }

  /**
   * 只有 ToolExecutor 完成权限确认后才会调用 commit，因此这里可以真正落盘写入。
   */
  const written = await context.workspace.writeFile(input.path, input.content);
  context.readTracker.updateAfterWrite(written.path, input.content, written.sizeBytes);

  // 写入后副作用（LSP 诊断注入）：吞错，绝不拖垮写入本身。
  const extra = await invokeOnFileWritten(onFileWritten, written.path, input.content, context);

  return {
    content: [`Wrote file ${written.path}.`, preview.diff, extra].filter(Boolean).join("\n"),
    metadata: createMetadata(written.path, target.created, target.oldSizeBytes, written.sizeBytes, "approved"),
  };

  async function checkStaleBeforeCommit(
    path: string,
    preparedTarget: PreparedWriteTarget,
    preparedPreview: WritePreview,
  ): Promise<ToolResult | undefined> {
    /**
     * 覆盖已有文件时，commit 前再次检查文件是否仍然是 prepare 时的版本。
     * 新建文件没有旧内容 hash，但 workspace.writeFile 仍会做 path safety 和目录拒绝。
     */
    if (!preparedTarget.created && preparedTarget.preparedHash) {
      const latestFile = await context.workspace.readFileWithMeta(path);

      if (latestFile.truncated || hashContent(latestFile.content) !== preparedTarget.preparedHash) {
        return createStaleAfterPrepareResult(path, preparedTarget, preparedPreview);
      }
    }

    /**
     * 新建文件在用户确认期间也可能被其他进程创建。
     *
     * 如果目标已经出现，继续 writeFile 会变成“覆盖一个模型没看过的新文件”，因此也要拒绝。
     */
    if (preparedTarget.created) {
      const latestFile = await tryReadExistingFile(path, context);

      if (latestFile) {
        return createStaleAfterPrepareResult(path, preparedTarget, preparedPreview);
      }
    }

    return undefined;
  }
}

function createStaleAfterPrepareResult(
  path: string,
  target: PreparedWriteTarget,
  preview: WritePreview,
): ToolResult {
  return {
    content: "File changed after the write preview was prepared. Please read the file again before writing.",
    isError: true,
    metadata: {
      ...createMetadata(path, target.created, target.oldSizeBytes, preview.newSizeBytes, "not_requested"),
      permission: {
        behavior: "deny",
        decisionReason: "stale_after_prepare",
      },
    },
  };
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
): Promise<ExistingFile | undefined> {
  try {
    return await context.workspace.readFileWithMeta(path);
  } catch (error) {
    if (isNotFoundError(error)) {
      return undefined;
    }

    throw error;
  }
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
