/**
 * Deferred tools 自适应阈值判定（spec §3.7）。
 *
 * 全量实体化（关闭 deferred，所有 MCP 工具直接进 tools 数组）当且仅当两个条件
 * 同时满足：
 *   1. 所有 MCP 工具 schema 估算总 token < deferThreshold（-1 表示不看 token）；
 *   2. 全量实体化后工具总数（内置 + MCP）≤ deferToolCountCap（-1 表示不看数量）。
 * 任一不满足就启用 deferred。
 *
 * deferThreshold=0 表示强制全部 defer（即使 token 为 0 也不满足 <0）。
 */
import type { McpRuntimeConfig } from "../config/types.js";
import type { ToolSearchEntry } from "./search.js";

export type AdaptiveDecision = {
  /** 是否启用 deferred（true = MCP 工具默认延迟加载）。 */
  defer: boolean;
  /** 估算的 MCP schema 总 token（调试/日志用）。 */
  estimatedMcpTokens: number;
  /** 全量实体化后的工具总数。 */
  totalToolCount: number;
};

/** 粗略估算单个工具 schema 的 token：JSON 字节数 ÷ 3 × 1.15，与 working-memory 同口径。 */
export function estimateToolSchemaTokens(entry: ToolSearchEntry): number {
  const chars = JSON.stringify(entry.inputSchema ?? {}).length
    + entry.fullName.length
    + (entry.description?.length ?? 0);
  return Math.ceil(chars / 3 * 1.15);
}

/**
 * 判定本次会话是否启用 deferred。
 *
 * @param deferrableEntries 可被延迟加载的 MCP 工具条目（即非 alwaysLoad；alwaysLoad
 *   工具的 schema 始终在 tools 数组里，不参与"因 defer 而省下"的 token 估算）
 * @param totalToolCount 全量实体化后工具菜单的总数（内置 + 全部 MCP，含 alwaysLoad）。
 *   调用方通常直接取 ToolRegistry.list().length，它恰好是注册表里所有工具数。
 * @param runtime 阈值配置
 */
export function decideDeferral(
  deferrableEntries: ToolSearchEntry[],
  totalToolCount: number,
  runtime: McpRuntimeConfig,
): AdaptiveDecision {
  const estimatedMcpTokens = deferrableEntries.reduce(
    (sum, e) => sum + estimateToolSchemaTokens(e),
    0,
  );

  const threshold = runtime.deferThreshold;
  const countCap = runtime.deferToolCountCap;

  // token 维度：-1 关闭检查；否则要求估算 token 严格小于阈值（0 → 永不满足，强制 defer）。
  const tokenOk = threshold === -1 ? true : estimatedMcpTokens < threshold;
  // 数量维度：-1 关闭检查；否则要求总数 ≤ 上限。
  const countOk = countCap === -1 ? true : totalToolCount <= countCap;

  return {
    defer: !(tokenOk && countOk),
    estimatedMcpTokens,
    totalToolCount,
  };
}
