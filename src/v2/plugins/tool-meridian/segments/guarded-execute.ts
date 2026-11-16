/**
 * guardedExecute（受防护执行）段：输入形状检查 → 风险分级 → 调 execute → 异常归一化。
 *
 * "guarded" 的含义：M4 的权限针挂在本槽位的 before 穴道上，是 short-circuit 语义——
 * 拒绝时根本进不到本段。本段自身只负责执行期防护，不做权限决策。
 *
 * 收口纪律（与 v1 executor 对齐）：
 * - claim 已写 outcome（未知工具）→ no-op，不覆盖认领结果；
 * - 输入不是普通对象（数组/null/原始值）→ error outcome，文案对齐 v1；
 * - execute 抛异常 → 归一化成 error outcome，turn 继续；唯独 abort 类错误原样上抛，
 *   因为中断是 turn 级生命周期事件，不是工具失败，不能伪装成 tool_result 让 turn 假跑完。
 */
import { MeridianAbortError } from "../../../kernel/index.js";
import type { SegmentHandler } from "../../../kernel/index.js";
import { resolveToolRisk } from "../risk.js";
import { TOOL_MERIDIAN, type ToolExecuteContext, type ToolTurnQi } from "../types.js";

/** 未知形态入参的摘要：只给类型线索，不把整个畸形值塞进正文污染上下文。 */
function describeInput(input: unknown): string {
  if (input === null) return "null";
  if (Array.isArray(input)) return "array";
  return typeof input;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const guardedExecuteSegment: SegmentHandler = async (rawQi) => {
  const qi = rawQi as unknown as ToolTurnQi;
  const state = qi.toolExecution;

  // claim 段（未知工具）或 before:guardedExecute 上的权限针（短路拒绝）已收口。
  if (state.outcome) return;
  const tool = state.tool;
  if (!tool) {
    // 没有工具也没有 outcome 只可能是经络装配被误改（claim 没跑），loud fail。
    throw new Error("guardedExecute 段缺少认领结果：claim 段未产出 tool 或 error outcome");
  }

  const { call } = state;
  if (typeof call.input !== "object" || call.input === null || Array.isArray(call.input)) {
    state.outcome = {
      toolCallId: call.id,
      name: tool.name,
      content: `Invalid input for tool ${tool.name}: expected an object, got ${describeInput(call.input)}.`,
      isError: true,
      metadata: { reason: "invalid_input" },
    };
    return;
  }

  // 风险分级：权限针（before:guardedExecute）可能已对非只读工具算过分级并写入
  // state.risk，这里直接复用，保证 classify 全程只被调用一次、询问与落桶级别一致；
  // 直调段体的单测或只读工具（权限针不分级直接放行）下 state.risk 为空，由本处兜底。
  const risk = state.risk ?? resolveToolRisk(tool, call.input);
  state.risk = risk;

  const context: ToolExecuteContext = {
    signal: qi.turn.abort,
    zang: qi.zang,
    turnId: qi.turn.id,
  };

  try {
    const result = await tool.execute(context, call.input);
    state.outcome = {
      toolCallId: call.id,
      name: tool.name,
      content: result.content,
      ...(result.isError !== undefined ? { isError: result.isError } : {}),
      // risk 进 metadata：不直接给模型看，但随 sessions 落桶可供调试/审计。
      metadata: { risk, ...(result.metadata ?? {}) },
    };
  } catch (error) {
    // abort 透传第一判定：MeridianAbortError 或信号已 abort 都按 turn 中断上抛，
    // 经络名固定 "tool"（本脉名），与 compose 边界抛出的中断错误同构。
    if (error instanceof MeridianAbortError || qi.turn.abort.aborted) {
      throw new MeridianAbortError(TOOL_MERIDIAN);
    }
    state.outcome = {
      toolCallId: call.id,
      name: tool.name,
      content: `工具执行失败：${errorMessage(error)}`,
      isError: true,
      metadata: { reason: "execute_exception", risk },
    };
  }
};
