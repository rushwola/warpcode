import { LoopForgeError } from "../utils/errors.js";
import { MAX_FILE_BYTES } from "./limits.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

/**
 * read_file 工具的输入类型。
 *
 * path 来自模型生成的 tool call input。即使 TypeScript 层定义了类型，运行时仍然需要
 * 校验，因为模型传入的数据不可信。
 */
export type ReadFileInput = {
  path: string;
};

/**
 * 暴露给模型的 read_file 输入 schema。
 *
 * v0.2 先手写最小 JSON Schema，方便直接理解 tool calling 协议中工具参数 schema
 * 是如何传给模型的。后续工具数量增加后，再考虑引入 Zod 等 schema 库。
 */
export const readFileInputSchema: JsonSchema = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Path to the file to read, relative to the workspace root.",
    },
  },
  required: ["path"],
  additionalProperties: false,
};

/**
 * 读取当前 workspace 内文本文件的工具。
 *
 * 这个工具是 v0.2 的第一个真实工具，也是 manual tool loop 的最小验证点。
 * 它必须通过 ToolContext.workspace 读取文件，不能直接访问 fs，从而保证路径安全逻辑
 * 集中在 workspace layer。
 */
export const readFileTool: ToolDefinition<ReadFileInput> = {
  name: "read_file",
  description: "Read a text file from the current workspace.",
  inputSchema: readFileInputSchema,
  isReadOnly: true,
  isConcurrencySafe: true,

  async run(input, context): Promise<ToolResult> {
    /**
     * 模型生成的 tool input 仍然是不可信数据，所以即使 TypeScript 泛型写了
     * ReadFileInput，也必须在运行时检查 path 是否存在且非空。
     */
    const parsed = parseReadFileInput(input);

    /**
     * 文件读取统一委托给 Workspace。
     *
     * 工具层不直接调用 fs，也不自己拼接绝对路径；Workspace 会负责 path safety、目录拒绝、
     * 文件大小限制和截断信息。这样后续其他文件工具也能复用同一套边界规则。
     */
    const file = await context.workspace.readFileWithMeta(parsed.path);

    if (!file.truncated) {
      /**
       * 只有完整读取的文件才记录为可编辑快照。
       *
       * 截断内容不能代表完整文件版本，后续 edit_file / write_file 不能基于它安全写入。
       */
      context.readTracker.rememberRead(parsed.path, file.content, file.sizeBytes);
    }

    /**
     * 如果 Workspace 已经截断了内容，需要在正文里显式告诉模型。
     *
     * metadata.truncated 方便 harness / session log 调试；content 中的说明则是给模型看的，
     * 避免模型误以为自己拿到了完整文件。
     */
    const content = file.truncated
      ? [
          `File truncated: showing first ${MAX_FILE_BYTES} bytes of ${file.sizeBytes}.`,
          file.content,
        ].join("\n")
      : file.content;

    return {
      content,
      /**
       * metadata 不直接作为正文发给模型，但会进入 tool_result 结构，供 session log、调试
       * 和后续 context manager 判断工具结果是否被截断。
       */
      metadata: {
        path: parsed.path,
        sizeBytes: file.sizeBytes,
        truncated: file.truncated,
      },
    };
  },
};

/**
 * 对 read_file 的运行时输入做最小校验。
 *
 * ToolExecutor 在 v0.2 只保证 input 是普通对象，具体字段仍由工具自己校验。
 * 后续引入 JSON Schema 校验器后，这部分可以收敛到统一的输入校验流程。
 */
function parseReadFileInput(input: ReadFileInput): ReadFileInput {
  if (typeof input.path !== "string" || input.path.trim() === "") {
    throw new LoopForgeError("read_file requires a non-empty string path.");
  }

  return {
    path: input.path,
  };
}
