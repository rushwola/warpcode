import { LoopForgeError } from "../utils/errors.js";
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
    const parsed = parseReadFileInput(input);
    const content = await context.workspace.readFile(parsed.path);

    return {
      content,
      metadata: {
        path: parsed.path,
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
