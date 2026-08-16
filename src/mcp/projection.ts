/**
 * 把 MCP tool descriptor 投影为 Warpcode 内部的 ToolDefinition（spec §7.2）。
 *
 * 设计要点：
 * - 用工厂函数逐个创建，不采用原型 spread（temp/claude 的做法），每个工具闭包
 *   绑定自己的 server/tool，避免原型链污染和 this 绑定坑；
 * - 工具全名 `mcp__<normalizedServer>__<tool>`，双下划线分隔，便于按前缀批量注销；
 * - description 前缀 `[MCP: <server>]` 让模型在延迟清单里知道工具来源；
 * - `deferred = !alwaysLoad`：默认延迟加载，只有 _meta 标记 alwaysLoad 才始终导出；
 * - run() 委托回 McpToolCaller（registry），MCP 工具因此成为普通 ToolDefinition，
 *   走 ToolExecutor → PermissionGate → 事件 → session log → AbortSignal 同一主干，
 *   不新增执行路径。
 */
import type { ToolDefinition, ToolResult } from "../tools/types.js";
import type { McpToolCaller, McpServerHandle, McpToolDescriptor } from "./types.js";

/** inputSchema 以 unknown 进入，这里按 ToolDefinition 期望的 JsonSchema 透传。 */
export function createMcpToolDefinition(
  server: Pick<McpServerHandle, "id" | "normalizedName">,
  tool: McpToolDescriptor,
  caller: McpToolCaller,
): ToolDefinition {
  const fullName = `mcp__${server.normalizedName}__${tool.name}`;
  const description = `[MCP: ${server.id}] ${tool.description ?? ""}`.trim();

  return {
    name: fullName,
    description,
    inputSchema: tool.inputSchema as ToolDefinition["inputSchema"],
    isReadOnly: tool.annotations?.readOnlyHint ?? false,
    isConcurrencySafe: tool.annotations?.idempotentHint ?? false,
    deferred: tool.alwaysLoad !== true,
    // destructiveHint 工具永远走强制确认（权限门硬护栏，bypassPermissions 也不放行）。
    destructive: tool.annotations?.destructiveHint === true,
    // 记录来源 server id，供权限门做"本会话放行该 server 全部工具"和 UI 展示。
    mcpServerId: server.id,
    async run(input, context): Promise<ToolResult> {
      // input 由 provider 按 schema 解析为对象；MCP 要求 arguments 是 record。
      const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      return caller.callTool(server.id, tool.name, args, context.signal);
    },
  };
}
