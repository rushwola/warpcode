import { WarpcodeError } from "../utils/errors.js";
import { toLlmToolDefinition, type ToolDefinition } from "./types.js";
import type { LlmToolDefinition } from "../llm/provider.js";

/**
 * 工具注册表。
 *
 * 它是 harness 内部工具集合的唯一入口：main loop 不应该手动维护工具数组，
 * provider adapter 也不应该直接接触可执行 ToolDefinition。
 *
 * v1.0 支持 deferred 工具（MCP）：deferred 工具注册后默认不导出给模型，只在
 * `toLlmToolDefinitions(loadedSet)` 命中会话级 loaded 集合时才以完整 schema 出现。
 * 注册/注销是同步的；MCP server 启用/禁用时经 unregisterByPrefix 批量清理。
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  /** 注册一个工具。工具名必须唯一，避免模型调用时出现歧义。 */
  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new WarpcodeError(`Tool already registered: ${tool.name}`);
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

  /** 注销单个工具；不存在时幂等。 */
  unregister(name: string): void {
    this.tools.delete(name);
  }

  /**
   * 注销所有名字以 `<prefix>__` 开头的工具（一个 MCP server 的所有投影工具）。
   * 用 `__` 边界避免 `foo` 误删 `foobar__x`。
   *
   * @returns 被注销的工具名列表（供上层清理 loaded 集合）。
   */
  unregisterByPrefix(prefix: string): string[] {
    const removed: string[] = [];
    const marker = `${prefix}__`;
    for (const name of this.tools.keys()) {
      if (name.startsWith(marker)) {
        this.tools.delete(name);
        removed.push(name);
      }
    }
    return removed;
  }

  /** 列出所有 deferred 工具（供延迟清单段拼"名字 + 一句话描述"）。 */
  listDeferred(): ToolDefinition[] {
    return this.list().filter((tool) => tool.deferred === true);
  }

  /**
   * 生成传给 LLM 的工具 schema 描述。
   *
   * 这一步会把内部 ToolDefinition 投影为 LlmToolDefinition，去掉 run 等执行细节。
   *
   * @param loadedDeferredNames 当前会话已通过 tool_search 加载的 deferred 工具名集合。
   *   - 非 deferred 工具始终导出；
   *   - deferred 工具仅当名字在集合中时才导出完整 schema；
   *   - 集合里某个名字已不在注册表（server 被禁用/崩溃）时容错跳过。
   */
  toLlmToolDefinitions(loadedDeferredNames?: Set<string>): LlmToolDefinition[] {
    const result: LlmToolDefinition[] = [];
    for (const tool of this.tools.values()) {
      if (tool.deferred === true) {
        if (loadedDeferredNames?.has(tool.name)) {
          result.push(toLlmToolDefinition(tool));
        }
        // 未加载的 deferred 工具：不导出 schema。
      } else {
        result.push(toLlmToolDefinition(tool));
      }
    }
    return result;
  }
}
