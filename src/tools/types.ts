import type {
  JsonSchema,
  LlmToolCallContent,
  LlmToolDefinition,
  LlmToolResultContent,
} from "../llm/provider.js";
import type { Workspace } from "../workspace/types.js";

/**
 * 工具执行时由 harness 注入的运行时上下文。
 *
 * v0.2 只包含 workspace，因为当前唯一真实工具 read_file 只需要访问工作区文件。
 * 后续可以继续加入 sessionLog、permissionGate、abortSignal、logger 等能力。
 */
export type ToolContext = {
  workspace: Workspace;
};

/**
 * 工具自己的内部执行结果。
 *
 * 这个类型属于工具层，不直接等同于回灌给 LLM 的 tool_result content block。
 * ToolExecutor 会把 ToolResult 包装成 LlmToolResultContent，并补上 toolCallId。
 */
export type ToolResult = {
  content: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
};

/**
 * harness 内部可执行工具定义。
 *
 * ToolDefinition 比 LlmToolDefinition 更丰富：它不仅包含给模型看的 name / description /
 * inputSchema，还包含执行函数和工具元信息。模型只会看到从它投影出来的 LlmToolDefinition。
 */
export type ToolDefinition<Input = unknown> = {
  name: string;
  description: string;
  inputSchema: JsonSchema;

  /** 是否只读。v0.2 只做标记，后续工具编排可据此并发执行只读工具。 */
  isReadOnly: boolean;

  /** 是否可安全并发。v0.2 只做标记，后续工具编排再使用。 */
  isConcurrencySafe: boolean;

  /** 具体工具自己的运行逻辑。 */
  run(input: Input, context: ToolContext): Promise<ToolResult>;
};

/**
 * 把内部可执行工具定义投影成 LLM 可见的工具 schema。
 *
 * 这里刻意丢弃 run、isReadOnly、isConcurrencySafe 等内部字段，避免把 harness 执行细节
 * 暴露给模型或 provider adapter。
 */
export function toLlmToolDefinition(tool: ToolDefinition): LlmToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

export type { JsonSchema, LlmToolCallContent, LlmToolResultContent };
