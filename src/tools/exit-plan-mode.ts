/**
 * exit_plan_mode 工具。
 *
 * 模型完成只读探索、用 update_todo 建好分步计划后，调用本工具提交计划给用户审批。
 *
 * 流程（two-phase prepare/commit）：
 * 1. prepare：校验当前确实在 plan 模式，从 sessionState 读取当前 todos，
 *    生成带 plan 全文 + 结构化 todos 的 PermissionPrompt（不修改任何状态）。
 * 2. ToolExecutor 过 PermissionGate：plan 模式下只有 exit_plan_mode 能进入确认流程，
 *    决策为 confirm，触发用户审批。
 * 3. 用户批准 → commit：恢复进入 plan 之前的模式（prePlanMode），返回“计划已批准”。
 *    用户拒绝 → commit 不执行，模型收到拒绝结果，留在 plan 模式修改计划重新提交。
 *
 * 设计要点：
 * - isReadOnly: true：工具本身不写文件、不执行命令；但它通过 prepare 触发审批流程，
 *   “退出 plan”这个副作用被封装在 commit 中，只有用户批准后才发生。
 * - 计划内容完全通过 `plan` 参数传递，随对话历史持久化，不生成磁盘 plan 文件
 *   （这是 v0.16.1 的最小实现；未来可增强为外部编辑器编辑）。
 * - 与 enter_plan_mode 一样通过工厂闭包捕获 PermissionGate。
 */

import { AgentLoomError } from "../utils/errors.js";
import type { PermissionGate } from "../permissions/gate.js";
import type { SessionTodoItem } from "../session/state-types.js";
import type {
  JsonSchema,
  PreparedToolAction,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from "./types.js";

export type ExitPlanModeInput = {
  /** 计划摘要全文：展示给用户审批的完整计划文本。 */
  plan: string;
};

const inputSchema: JsonSchema = {
  type: "object",
  properties: {
    plan: {
      type: "string",
      description:
        "A complete summary of the plan you want the user to approve. " +
        "Describe the approach, the files/areas affected, the ordered steps, and any trade-offs. " +
        "Use update_todo first to lay out the concrete step list; this text is the narrative summary.",
    },
  },
  required: ["plan"],
  additionalProperties: false,
};

/**
 * 创建 exit_plan_mode 工具。
 *
 * @param gate - 共享的权限门，commit 阶段调用 restorePrePlanMode
 */
export function createExitPlanModeTool(gate: PermissionGate): ToolDefinition<ExitPlanModeInput> {
  return {
    name: "exit_plan_mode",
    description:
      "Submit your plan for user approval to exit Plan Mode. " +
      "Call this ONLY after you have thoroughly explored with read-only tools and laid out the " +
      "steps with update_todo. Pass a complete plan summary. If the user approves, you will leave " +
      "Plan Mode and can begin making changes; if rejected, you stay in Plan Mode and should revise.",
    inputSchema,
    // 本身不写文件，但通过 prepare/commit 控制模式切换。
    isReadOnly: true,
    isConcurrencySafe: false,

    async prepare(input: ExitPlanModeInput, context: ToolContext): Promise<PreparedToolAction> {
      // 模型参数来自工具调用，属于不可信输入：运行时校验非空字符串。
      const plan = typeof input.plan === "string" ? input.plan.trim() : "";
      if (plan.length === 0) {
        throw new AgentLoomError("exit_plan_mode requires a non-empty `plan` string.");
      }

      // 不在 plan 模式时调用是逻辑错误：直接抛错，ToolExecutor 会转成错误 tool_result 回灌。
      if (gate.getMode() !== "plan") {
        throw new AgentLoomError(
          "exit_plan_mode can only be called while in Plan Mode. Call enter_plan_mode first.",
        );
      }

      // 从会话状态读取当前 todos，作为结构化步骤随计划一起展示给用户审批。
      // getTodos 返回副本，这里直接引用安全。
      const todos: SessionTodoItem[] = context.sessionState?.todos?.getTodos() ?? [];

      return {
        prompt: {
          toolName: "exit_plan_mode",
          message: "📋 Plan to Implement",
          plan,
          todos,
        },

        async commit(): Promise<ToolResult> {
          // 只有用户批准后才走到这里：恢复进入 plan 之前的模式。
          const restored = gate.restorePrePlanMode();

          const taskCount = todos.length;
          return {
            content:
              `Plan approved. Exiting Plan Mode and returning to ${restored} mode. ` +
              `Begin executing the plan${taskCount > 0 ? ` (${taskCount} steps)` : ""}, ` +
              `starting with the first in_progress/pending todo.`,
            // Runtime 在 onToolResult 边界识别 metadata，发射 modeChanged 并写 session log。
            metadata: {
              kind: "plan_mode_change",
              from: "plan",
              to: restored,
              reason: "plan_approved",
            },
          };
        },
      };
    },
  };
}
