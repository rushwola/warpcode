import { LoopForgeError } from "../utils/errors.js";
import { ToolRegistry } from "../tools/registry.js";

/**
 * v0.15 严格固定的只读工具白名单。
 *
 * 只包含四个纯文件只读工具。web_search / web_fetch 当前是需要权限确认的
 * 外部访问工具（isReadOnly: false），v0.15 不纳入。update_todo 依赖
 * session state，不属于探索必要能力，也排除。
 */
export const READONLY_TOOL_WHITELIST = [
  "read_file",
  "list_files",
  "glob",
  "grep",
];

/**
 * 从父注册表创建只包含白名单工具的受限 ToolRegistry。
 *
 * 每个选中工具必须存在且 isReadOnly 标记为 true，防止同名但被改造为
 * 可写工具的误入。四个基础工具是硬依赖，缺失时直接失败，不静默降级。
 */
export function createReadOnlyToolRegistry(
  parent: ToolRegistry,
): ToolRegistry {
  const filtered = new ToolRegistry();

  for (const name of READONLY_TOOL_WHITELIST) {
    const tool = parent.get(name);
    if (!tool) {
      throw new LoopForgeError(
        `Missing required subagent tool "${name}": not found in parent registry.`,
      );
    }
    if (!tool.isReadOnly) {
      throw new LoopForgeError(
        `Security: "${name}" is not marked read-only in parent registry.`,
      );
    }
    filtered.register(tool);
  }

  return filtered;
}