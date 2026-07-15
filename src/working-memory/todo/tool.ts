import type { ToolDefinition, ToolResult } from "../../tools/types.js";
import { TODO_FULL_DESCRIPTION } from "./prompt.js";
import type { TodoItem, TodoStatus } from "./types.js";

/**
 * update_todo 工具：完全覆盖语义的任务状态更新工具。
 *
 * 为什么只做一个工具而不是 CRUD 四件套：
 * - 4 个工具 → 模型心智复杂，可能漏调、乱序
 * - 多工具组合 → 状态不一致风险
 * - 完全覆盖 → 一次调用完成新增/修改/删除/重排，天然幂等
 *
 * 面向 LLM 的工具设计原则：幂等、粗粒度、无状态。
 * 参考 Claude Code 的 TodoWriteTool 实现。
 */

const TODO_STATUSES: TodoStatus[] = ["pending", "in_progress", "completed"];

/**
 * JSON Schema 定义（和 JsonSchema 类型对齐）。
 */
const todoItemSchema = {
  type: "object",
  properties: {
    content: {
      type: "string",
      description: "任务描述（祈使句），例如 '分析项目结构'",
    },
    status: {
      type: "string",
      enum: TODO_STATUSES,
      description: "任务状态：pending / in_progress / completed",
    },
    activeForm: {
      type: "string",
      description: "进行时描述，例如 '正在分析项目结构'",
    },
  },
  required: ["content", "status", "activeForm"],
  additionalProperties: false,
} as const;

const inputSchema = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: todoItemSchema,
      description: "完整的 todo 列表，会完全替换当前列表",
    },
  },
  required: ["items"],
  additionalProperties: false,
} as const;

/**
 * 校验单个 TodoItem，返回清洗后的合法 item 或 null（不合法）。
 *
 * 模型返回的 input 是 unknown 类型（JSON 反序列化结果），不能信任其结构。
 * 这里做运行时防御性校验，避免模型传入非法值导致 harness 崩溃或 UI 渲染异常。
 *
 * 校验规则：
 * 1. 必须是普通对象（不能是 null、数组、原始类型）
 * 2. content / activeForm 必须是非空字符串（trim 后判断）
 * 3. status 必须是三个合法值之一（pending / in_progress / completed）
 *
 * 注意：index 参数当前未用于校验结果，但保留它是为了后续在错误信息中
 * 报告"第 N 项格式有误"，方便模型定位修正。
 */
function validateAndCleanItem(raw: unknown, index: number): TodoItem | null {
  // 第一步：类型守卫——必须是非 null 的普通对象，排除数组
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const item = raw as Record<string, unknown>;

  // 第二步：逐字段提取，类型不对则置为空串（后续会统一判空拒绝）
  // trim() 是为了防止模型传入全空格的"有效"字符串
  const content = typeof item.content === "string" ? item.content.trim() : "";
  const status = typeof item.status === "string" ? item.status : "";
  const activeForm = typeof item.activeForm === "string" ? item.activeForm.trim() : "";

  // 第三步：非空校验——content 和 activeForm 都不能为空
  if (!content || !activeForm) return null;

  // 第四步：status 必须是合法枚举值，防止模型拼错（如 "done"/"wip"/"started"）
  if (!TODO_STATUSES.includes(status as TodoStatus)) return null;

  // 通过全部校验，返回清洗后的 item（字符串已 trim，status 已确认合法）
  return { content, status: status as TodoStatus, activeForm };
}

/**
 * update_todo 工具定义。
 *
 * 关键属性：
 * - isReadOnly: true —— 虽然修改内存 todo state，但没有文件系统/网络/外部副作用，
 *   从"外部世界"视角是只读的。标记为 true 让 PermissionGate 直接放行，不需要确认。
 *   这是刻意的务实选择：todo 是 harness 内部状态，用户审批 todo 变化没有意义。
 * - isConcurrencySafe: false —— todo 是全局状态，多个并行工具同时更新会产生竞争。
 *   v0.9 还没有工具并发执行（executeToolCalls 是串行的），这里是文档性标记。
 */
export const updateTodoTool: ToolDefinition = {
  name: "update_todo",
  description: TODO_FULL_DESCRIPTION,
  inputSchema: inputSchema as unknown as import("../../tools/types.js").JsonSchema,
  isReadOnly: true,
  isConcurrencySafe: false,

  async run(input, context): Promise<ToolResult> {
    // ─── 1. 校验 sessionState.todos 是否存在 ───────────────────────────
    const todoState = context.sessionState?.todos;
    if (!todoState) {
      return {
        content: "Error: session state is not available. Todo tool is disabled in this context.",
        isError: true,
      };
    }

    // ─── 2. 校验 input.items 是数组 ────────────────────────────────────
    const rawItems = (input as Record<string, unknown>).items;
    if (!Array.isArray(rawItems)) {
      return {
        content: "Error: items must be an array of todo items.",
        isError: true,
      };
    }

    // ─── 3. 逐项校验、清洗 ──────────────────────────────────────────────
    const validItems: TodoItem[] = [];
    const invalidIndexes: number[] = [];
    for (let i = 0; i < rawItems.length; i++) {
      const cleaned = validateAndCleanItem(rawItems[i], i);
      if (cleaned) {
        validItems.push(cleaned);
      } else {
        invalidIndexes.push(i);
      }
    }

    if (validItems.length === 0) {
      return {
        content:
          "Error: no valid todo items provided. Each item needs non-empty content (imperative), valid status (pending/in_progress/completed), and non-empty activeForm (present continuous).",
        isError: true,
      };
    }

    // ─── 4. 统计 in_progress 数量并给出软警告（不阻塞） ────────────────
    const inProgressCount = validItems.filter((i) => i.status === "in_progress").length;
    const warnings: string[] = [];
    if (inProgressCount === 0 && rawItems.length > 0) {
      warnings.push("Note: no item is marked in_progress. Consider marking the next task as in_progress.");
    } else if (inProgressCount > 1) {
      warnings.push(`Note: ${inProgressCount} items are marked in_progress. It is recommended to have exactly one item in_progress at a time.`);
    }
    if (invalidIndexes.length > 0) {
      warnings.push(`Note: ${invalidIndexes.length} invalid items were ignored (at indexes: ${invalidIndexes.join(", ")}).`);
    }

    // ─── 5. 判断是否全部完成 → 清空 ─────────────────────────────────────
    const allDone = validItems.every((i) => i.status === "completed");
    const newTodos = allDone ? [] : validItems;

    // ─── 6. 更新内存状态 ────────────────────────────────────────────────
    // 只更新内存，不触发 UI 回调——UI 事件分发是 Agent 层的职责，
    // tool 层不感知 UI。Agent 层在 executeToolCalls 后会检测到
    // update_todo 执行完毕，从 RunningSession 读取最新 state 并分发 onTodoUpdated。
    todoState.setTodos(newTodos);

    // ─── 7. 构造返回给模型的消息 ────────────────────────────────────────
    let message: string;
    if (allDone) {
      message = [
        `All ${validItems.length} tasks completed! Todo list cleared.`,
        "",
        "Completed:",
        ...validItems.map((i) => `- [x] ${i.content}`),
        "",
        "You can now summarize what was accomplished for the user.",
      ].join("\n");
    } else {
      const completed = validItems.filter((i) => i.status === "completed").length;
      const inProgress = validItems.filter((i) => i.status === "in_progress").length;
      const pending = validItems.filter((i) => i.status === "pending").length;

      message = [
        `Todo list updated. ${validItems.length} items total (${completed} completed, ${inProgress} in_progress, ${pending} pending).`,
        ...(warnings.length > 0 ? ["", ...warnings] : []),
      ].join("\n");
    }

    return { content: message };
  },
};
