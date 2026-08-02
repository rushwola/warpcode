/**
 * enter_plan_mode 工具。
 *
 * 模型在处理“先规划再动手”类大任务时主动调用，切换到只读规划模式。
 *
 * 设计要点：
 * - isReadOnly: true —— 进入 Plan Mode 只收窄权限、不产生任何副作用，
 *   因此在任何模式下都可直接执行，不需要用户确认。
 * - 仅实现 run（run-only），不走 two-phase prepare/commit。
 * - 通过工厂闭包捕获 PermissionGate，不把 gate 塞进 ToolBusinessContext，
 *   保持工具业务上下文不持有权限编排能力（与 createSkillTool 同构）。
 * - commit 语义的状态变更（setMode）在 run 里直接完成，并通过 metadata
 *   把模式变更回传给 Runtime，由 Runtime 边界统一发射 modeChanged 事件、
 *   写 session log——工具层不感知 Runtime / UI。
 */

import type { PermissionGate } from "../permissions/gate.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

/**
 * 进入 Plan Mode 后回灌给模型的即时行为指引。
 *
 * 刻意写得详细、祈使句：tool_result 是离下一轮决策最近的上下文，
 * 比会话开头的 system prompt 执行力强，能兜底防止模型多轮工具调用后遗忘约束。
 */
const ENTER_PLAN_MODE_GUIDANCE = [
  "Entered Plan Mode. You are now in a read-only exploration and planning phase.",
  "",
  "In this mode, you should:",
  "1. Thoroughly explore the codebase using read_file, list_files, glob, and grep.",
  "2. Understand existing patterns, dependencies, and constraints.",
  "3. Consider multiple approaches and their trade-offs.",
  "4. Use update_todo to outline a concrete step-by-step plan.",
  "5. When ready, call exit_plan_mode with a plan summary for user approval.",
  "",
  "Remember: DO NOT edit files, run write commands, or make any changes yet. ",
  "This is a read-only phase. Call exit_plan_mode once you have a clear plan.",
].join("\n");

/** 无参数输入 schema。 */
const inputSchema: JsonSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

/**
 * 创建 enter_plan_mode 工具。
 *
 * @param gate - 共享的权限门，工具调用其 setMode 切换到 plan
 */
export function createEnterPlanModeTool(gate: PermissionGate): ToolDefinition {
  return {
    name: "enter_plan_mode",
    description:
      "Enter Plan Mode: a read-only exploration and planning phase. " +
      "Call this when the user wants a non-trivial change (refactor, feature, multi-file task) " +
      "and you should investigate and produce a plan before editing anything. " +
      "In Plan Mode you may only use read-only tools; finish by calling exit_plan_mode to submit your plan for approval.",
    inputSchema,
    // 只收窄权限、无副作用，视为只读：任何模式下都可直接进入 plan。
    isReadOnly: true,
    isConcurrencySafe: false,

    async run(): Promise<ToolResult> {
      // 幂等：已经在 plan 模式时不重复切换，直接重申行为指引。
      if (gate.getMode() === "plan") {
        return {
          content:
            "You are already in Plan Mode. Continue exploring with read-only tools and " +
            "call exit_plan_mode with your plan when ready.\n\n" +
            ENTER_PLAN_MODE_GUIDANCE,
        };
      }

      const from = gate.getMode();
      gate.setMode("plan");

      return {
        content: ENTER_PLAN_MODE_GUIDANCE,
        // Runtime 在 onToolResult 边界识别这个 metadata，发射事件并写 session log。
        metadata: {
          kind: "plan_mode_change",
          from,
          to: "plan",
          reason: "tool_call",
        },
      };
    },
  };
}
