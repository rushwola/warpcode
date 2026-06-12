import { LoopForgeError } from "../utils/errors.js";
import { toLlmToolDefinition, type ToolDefinition } from "./types.js";
import type { LlmToolDefinition } from "../llm/provider.js";

/**
 * 工具注册表。
 *
 * 它是 harness 内部工具集合的唯一入口：main loop 不应该手动维护工具数组，
 * provider adapter 也不应该直接接触可执行 ToolDefinition。
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  /** 注册一个工具。工具名必须唯一，避免模型调用时出现歧义。 */
  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new LoopForgeError(`Tool already registered: ${tool.name}`);
    }

    this.tools.set(tool.name, tool);
  }

  /** 根据名称查找工具。找不到时返回 undefined，由 ToolExecutor 统一包装错误结果。 */
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  /** 返回所有已注册工具。 */
  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /**
   * 生成传给 LLM 的工具 schema 描述。
   *
   * 这一步会把内部 ToolDefinition 投影为 LlmToolDefinition，去掉 run 等执行细节。
   */
  toLlmToolDefinitions(): LlmToolDefinition[] {
    return this.list().map(toLlmToolDefinition);
  }
}
