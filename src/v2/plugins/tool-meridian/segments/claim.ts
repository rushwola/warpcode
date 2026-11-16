/**
 * claim（认领）段：把模型的 tool_call 块认领到一个已注册工具。
 *
 * 关键策略——未知工具不炸 turn：v1 executor 的行为是把 Unknown tool 做成 error
 * tool_result 回灌，模型据此自纠（比如换一个工具名或放弃调用）。v2 保持同一语义：
 * 认领失败时直接写好 error outcome，guardedExecute 段见到 outcome 已存在便 no-op，
 * record 段照常收口，整个 turn 继续跑。
 *
 * toolCallStarted 在本段投影（而不是 record 段）：UI 卡片要在工具真正开始做功前
 * 就出现；未知工具也发，Started/Finished 事件严格一一配对，UI 不会留下悬挂卡片。
 */
import type { ProjectionBus } from "../../../contract/events.js";
import type { SegmentHandler } from "../../../kernel/index.js";
import type { ToolRegistryZang, ToolTurnQi } from "../types.js";

export const claimSegment: SegmentHandler = async (rawQi) => {
  const qi = rawQi as unknown as ToolTurnQi;
  const state = qi.toolExecution;
  const { call } = state;

  const projection = qi.zang.projection as ProjectionBus;
  projection.emit("toolCallStarted", { toolCallId: call.id, name: call.name });

  const registry = qi.zang.tools as ToolRegistryZang;
  const tool = await registry.get(call.name);

  if (!tool) {
    // 文案对齐 v1 src/tools/executor.ts:57，保持模型提示语的跨版本连续性。
    state.outcome = {
      toolCallId: call.id,
      name: call.name,
      content: `Unknown tool: ${call.name}`,
      isError: true,
      metadata: { reason: "unknown_tool" },
    };
    return;
  }

  state.tool = tool;
};
