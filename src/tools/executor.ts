import type { LlmToolCallContent, LlmToolResultContent } from "../llm/provider.js";
import type { ToolContext, ToolResult } from "./types.js";
import { ToolRegistry } from "./registry.js";

/**
 * 工具执行器。
 *
 * ToolExecutor 是 harness 层对一次 tool call 的统一执行入口。
 *
 * 它位于 main loop 和具体工具之间，承担“调度 / 防护 / 包装”的职责：
 *
 * 1. 根据模型生成的 tool name 从 ToolRegistry 中找到对应工具。
 * 2. 对模型传入的 input 做最小运行时检查。
 * 3. 调用具体工具的 `tool.run(...)`。
 * 4. 捕获工具执行过程中的异常。
 * 5. 把工具内部的 ToolResult 包装成 LLM message 可回灌的 LlmToolResultContent。
 *
 * 这样 main loop 不需要知道每个工具如何执行，也不需要处理工具不存在、输入不合法、
 * 工具抛异常等细节。main loop 只需要拿到一个标准化的 tool_result content block，
 * 再把它追加到 LlmMessage[] 中回灌给模型。
 */
export class ToolExecutor {
  constructor(private readonly registry: ToolRegistry) {}

  /**
   * 执行一次模型请求的工具调用。
   *
   * 输入是 LLM 层的 `LlmToolCallContent`：它表示“模型想调用哪个工具，以及传了什么参数”。
   * 输出是 LLM 层的 `LlmToolResultContent`：它表示“harness 执行工具后的结果，可以回灌给模型”。
   *
   * 这里是工具系统的统一边界：无论工具是否存在、输入是否有效、执行是否抛错，
   * 都会被转换成一个明确的 tool_result，而不是让异常直接穿透到 main loop。
   */
  async execute(
    toolCall: LlmToolCallContent,
    context: ToolContext,
  ): Promise<LlmToolResultContent> {
    /**
     * 第一步：根据工具名查找内部可执行工具定义。
     *
     * 模型生成的 tool call 只包含 name / id / input。真正的执行函数、schema、只读元信息
     * 都存在 ToolRegistry 保存的 ToolDefinition 中。
     */
    const tool = this.registry.get(toolCall.name);

    if (!tool) {
      /**
       * 工具不存在时，不让 agent loop 崩溃，而是把错误作为 tool_result 回灌给模型。
       * 这样模型可以根据错误调整策略，例如停止调用不存在的工具。
       */
      return createToolResult(toolCall.id, {
        content: `Unknown tool: ${toolCall.name}`,
        isError: true,
      });
    }

    if (!isObjectInput(toolCall.input)) {
      /**
       * v0.2 只做最小输入检查：模型传入的 input 必须是普通对象。
       *
       * 具体字段校验目前由工具自己负责，例如 read_file 会检查 path 是否为非空字符串。
       * 后续引入 JSON Schema validator 或 Zod 后，这里可以升级为统一 schema 校验入口。
       */
      return createToolResult(toolCall.id, {
        content: `Invalid input for tool ${toolCall.name}: expected an object.`,
        isError: true,
      });
    }

    try {
      /**
       * 第二步：调用具体工具自己的运行逻辑。
       *
       * 注意这里调用的是 `tool.run`，不是 ToolExecutor 自己处理业务。
       * ToolExecutor 负责执行编排，ToolDefinition.run 负责具体工具行为。
       */
      const result = await tool.run(toolCall.input, context);

      /**
       * 第三步：把工具内部结果包装成 LLM 可理解的 tool_result content block。
       */
      return createToolResult(toolCall.id, result);
    } catch (error) {
      /**
       * 工具执行出现异常时，同样转成错误 tool_result。
       *
       * 这能保证工具错误仍然进入模型上下文，让模型知道发生了什么，而不是让 Node 进程
       * 直接崩溃。后续权限系统、hook、telemetry 也可以在这个边界扩展。
       */
      return createToolResult(toolCall.id, {
        content: normalizeToolError(error),
        isError: true,
      });
    }
  }
}

/**
 * 把工具内部结果包装成 LLM message 可用的 tool_result content block。
 *
 * ToolResult 属于工具层，只描述工具自身执行后的结果；LlmToolResultContent 属于 LLM
 * message 层，必须额外包含 toolCallId，告诉模型这个结果对应哪一次 tool call。
 */
function createToolResult(
  toolCallId: string,
  result: ToolResult,
): LlmToolResultContent {
  return {
    type: "tool_result",
    toolCallId,
    content: result.content,
    isError: result.isError,
    metadata: result.metadata,
  };
}

/**
 * v0.2 的最小输入检查。
 *
 * 完整 JSON Schema 校验会在后续阶段增强。当前先确保模型传入的是普通对象，避免
 * 工具实现收到字符串、数组或 null 后直接崩溃。
 *
 * 为什么不允许数组？因为当前工具输入 schema 都是 object 形态，例如：
 * `{ "path": "README.md" }`。数组虽然在 JS 里也是 object，但不符合工具参数语义。
 */
function isObjectInput(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

/**
 * 将工具执行过程中的未知异常转成可读错误文本。
 *
 * TypeScript 的 catch 值是 unknown：它可能是 Error，也可能是字符串、数字或任意对象。
 * 统一转成 string 后，ToolExecutor 就能稳定地把异常写进错误 tool_result。
 */
function normalizeToolError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
