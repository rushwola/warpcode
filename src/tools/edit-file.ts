import { WarpcodeError } from "../utils/errors.js";
import { renderUnifiedDiff } from "./diff.js";
import { hashContent } from "./read-tracker.js";
import { invokeOnFileWritten } from "./file-written.js";
import type { ApprovalStatus, FileWrittenHandler, JsonSchema, PreparedToolAction, ToolContext, ToolDefinition, ToolResult } from "./types.js";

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
 * v0.5 起，edit_file 采用 two-phase 结构：prepare 阶段只生成候选修改和 diff preview，
 * commit 阶段才真正写入文件。用户确认由 ToolExecutor 在两个阶段之间统一处理。
 *
 * v1.1 改为工厂：可选注入 onFileWritten，在落盘后触发 LSP 诊断等副作用并把结果
 * 追加到工具输出。未注入时行为与旧静态单例完全一致（LSP 关闭即不传回调）。
 */
export function createEditFileTool(options: { onFileWritten?: FileWrittenHandler } = {}): ToolDefinition<EditFileInput> {
  return {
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

    async prepare(input, context): Promise<PreparedToolAction> {
      /**
       * prepare 阶段只负责生成可确认的编辑动作，不直接写入磁盘。
       * 真正的 workspace.writeFile 被封装在 commit 中，由 ToolExecutor 在权限通过后调用。
       */
      /** 第一步：把模型输入校验并归一化成工具内部可安全使用的结构。 */
      const parsed = parseEditFileInput(input);

      /**
       * 第二步：准备编辑目标。
       *
       * edit_file 只修改已有文件，因此必须确认：
       * 1. 文件在当前 session 中被完整 read_file 过
       * 2. 文件内容没有在 read 后变化
       * 3. oldString 在文件中精确出现一次
       */
      const target = await prepareEditTarget(parsed, context);

      /**
       * 第三步：基于旧内容和替换结果生成 diff preview。
       *
       * preview 只是给用户确认用，此时还没有写入磁盘。
       */
      const preview = createEditPreview(parsed, target);

      return {
        /**
         * prompt 是给 PermissionGate 和用户交互层看的确认材料。
         *
         * ToolExecutor 会用它决定是否需要询问用户；CLI / TUI / IDE 可以用其中的 path 和 diff
         * 渲染确认界面。
         */
        prompt: {
          toolName: "edit_file",
          message: `Approve edit to ${parsed.path}?`,
          path: parsed.path,
          diff: preview.diff,
        },
        /**
         * prepare 阶段还没有请求确认，所以 approvalStatus 记录为 not_requested。
         */
        metadata: createMetadata(parsed.path, target.oldSizeBytes, preview.newSizeBytes, "not_requested"),
        commit() {
          return commitEditFile(parsed, target, preview, context, options.onFileWritten);
        },
      };
    },
  };
}

/** 校验 edit_file 的模型输入，并把错误统一转换为清晰的工具错误。 */
function parseEditFileInput(input: EditFileInput): EditFileInput {
  if (typeof input.path !== "string" || input.path.trim() === "") {
    throw new WarpcodeError("edit_file requires a non-empty string path.");
  }

  if (typeof input.oldString !== "string" || input.oldString === "") {
    throw new WarpcodeError("edit_file requires a non-empty oldString.");
  }

  if (typeof input.newString !== "string") {
    throw new WarpcodeError("edit_file requires a string newString.");
  }

  if (input.oldString === input.newString) {
    throw new WarpcodeError("edit_file oldString and newString must be different.");
  }

  return input;
}

type PreparedEditTarget = {
  oldContent: string;
  oldSizeBytes: number;
  preparedHash: string;
};

async function prepareEditTarget(input: EditFileInput, context: ToolContext): Promise<PreparedEditTarget> {
  /**
   * 编辑已有文件前，必须能找到当前 session 中完整 read_file 产生的快照。
   *
   * 这是 edit_file 的核心安全假设：模型只能修改它已经完整读过的内容。
   */
  const snapshot = context.readTracker.getSnapshot(input.path);

  if (!snapshot) {
    throw new WarpcodeError("File must be read with read_file before edit_file can modify it.");
  }

  /**
   * 再次读取磁盘文件，用来做 staleness check 和 oldString 精确匹配。
   *
   * 即使 snapshot 存在，磁盘文件也可能在 read 之后被用户或其他进程修改。
   */
  const currentFile = await context.workspace.readFileWithMeta(input.path);

  /**
   * 如果文件太大而只能截断读取，就不能安全编辑。
   *
   * 因为模型没有看过完整文件内容，oldString 匹配可能不正确，diff preview 也不能代表
   * 完整的编辑效果。
   */
  if (currentFile.truncated) {
    throw new WarpcodeError("File is too large to edit safely because read_file would be truncated.");
  }

  const preparedHash = hashContent(currentFile.content);

  /**
   * 第一次 staleness check：确认当前磁盘内容仍然是模型上次 read_file 看到的版本。
   *
   * 如果文件已经变化，模型基于过期内容生成的 oldString 可能已经无效或位置错误。
   */
  if (preparedHash !== snapshot.contentHash) {
    throw new WarpcodeError("File changed since it was last read. Please read the file again before editing.");
  }

  /**
   * oldString 唯一性检查。
   *
   * edit_file 采用精确字符串替换，不是 patch 语义；如果 oldString 出现多次，工具无法判断
   * 模型想改哪一处，也不能保证 diff 就是用户批准的那个变化。
   */
  const occurrenceCount = countOccurrences(currentFile.content, input.oldString);

  if (occurrenceCount === 0) {
    throw new WarpcodeError("oldString was not found in the file.");
  }

  if (occurrenceCount > 1) {
    throw new WarpcodeError("oldString appears multiple times. Provide a more specific string.");
  }

  return {
    oldContent: currentFile.content,
    oldSizeBytes: currentFile.sizeBytes,
    preparedHash,
  };
}

type EditPreview = {
  diff: string;
  newContent: string;
  newSizeBytes: number;
};

function createEditPreview(input: EditFileInput, target: PreparedEditTarget): EditPreview {
  /**
   * 生成候选修改内容和 diff preview。
   *
   * 这里可以安全地做 replace，因为 prepareEditTarget 已经确认 oldString 精确出现一次。
   */
  const newContent = target.oldContent.replace(input.oldString, input.newString);

  return {
    diff: renderUnifiedDiff({
      path: input.path,
      oldContent: target.oldContent,
      newContent,
    }),
    newContent,
    newSizeBytes: byteLength(newContent),
  };
}

/** 无副作用钩子的默认单例，供测试和未启用 LSP 的场景复用。 */
export const editFileTool = createEditFileTool();

async function commitEditFile(
  input: EditFileInput,
  target: PreparedEditTarget,
  preview: EditPreview,
  context: ToolContext,
  onFileWritten?: FileWrittenHandler,
): Promise<ToolResult> {
  /**
   * commit 前再次做 staleness check。
   *
   * 用户查看 diff 和确认期间，文件可能被编辑器或其他进程修改；如果此时继续写入，就会
   * 覆盖用户没批准过的新内容。
   */
  const latestFile = await context.workspace.readFileWithMeta(input.path);

  if (latestFile.truncated || hashContent(latestFile.content) !== target.preparedHash) {
    return {
      content: "File changed after the edit preview was prepared. Please read the file again before editing.",
      isError: true,
      metadata: {
        ...createMetadata(input.path, target.oldSizeBytes, preview.newSizeBytes, "not_requested"),
        permission: {
          behavior: "deny",
          decisionReason: "stale_after_prepare",
        },
      },
    };
  }

  /**
   * 只有 ToolExecutor 完成权限确认后才会调用 commit，因此这里可以真正落盘写入。
   */
  const written = await context.workspace.writeFile(input.path, preview.newContent);
  context.readTracker.updateAfterWrite(written.path, preview.newContent, written.sizeBytes);

  const head = `Applied edit to ${written.path}.`;
  // 写入后副作用（LSP 诊断注入）：必须 try/catch，诊断失败绝不能让编辑本身失败。
  const extra = await invokeOnFileWritten(onFileWritten, written.path, preview.newContent, context);

  return {
    content: [head, preview.diff, extra].filter(Boolean).join("\n"),
    metadata: createMetadata(written.path, target.oldSizeBytes, written.sizeBytes, "approved"),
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
