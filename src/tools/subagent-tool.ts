import type { ToolDefinition, ToolResult } from "./types.js";
import type {
  RunSubagentInput,
  SubagentDeps,
  SubagentResult,
} from "../subagent/types.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  MAX_SUBAGENT_TURNS,
  normalizeSubagentMaxTurns,
  runSubagent,
} from "../subagent/run-subagent.js";

// 单次 run_subagent 调用最多启动 5 个子 Agent；超过时返回错误，让主 Agent 分批。
const MAX_SUBAGENT_COUNT = 5;

// 模型输入、单项输出和批量输出都设置硬上限，避免异常回复或超长路径撑爆主上下文。
const MAX_TASK_LENGTH = 2000;
const MAX_SUMMARY_LENGTH = 2000;
const MAX_FILES_PER_SUBAGENT = 20;
const MAX_FILES_TEXT_LENGTH = 2000;
const MAX_ERROR_LENGTH = 500;
const MAX_BATCH_RESULT_LENGTH = 12_000;

/**
 * 创建 `run_subagent` 工具。
 *
 * 工具工厂只捕获窄依赖（SubagentDeps：provider、model、父工具集、workspace），
 * 不依赖未完成的 AppDependencies 或主 ToolExecutor，因此可以在 bootstrap 中
 * 所有工具注册完成后、ToolExecutor 创建前注册。
 *
 * 第二个参数 `runner` 可在测试时注入替换运行函数，用于确定性并发验证而不依赖
 * 墙钟等待。生产环境下默认使用真实的 runSubagent。
 */
export function createSubagentTool(
  deps: SubagentDeps,
  runner: typeof runSubagent = runSubagent,
): ToolDefinition<RunSubagentInput> {
  return {
    name: "run_subagent",
    description: `Spawn one or more read-only sub-agents to explore the codebase in parallel.
Each sub-agent can only use read_file, list_files, glob, and grep.
They cannot modify files or run commands, and cannot access the network or the parent task state.
Use this for multi-dimensional code exploration tasks, e.g. "research auth, routing, and database layers in parallel".
Each sub-agent returns a summary and a list of files it examined. Maximum ${MAX_SUBAGENT_COUNT} sub-agents per call.`,
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "List of tasks, each spawns one independent read-only sub-agent.",
          items: {
            type: "object",
            properties: {
              description: {
                type: "string",
                description: "Clear, self-contained task description for this sub-agent. Must be independent of other tasks in the same call — sub-agents cannot see each other's results.",
              },
            },
            required: ["description"],
          },
        },
        max_turns: {
          type: "number",
          description: `Max turns per sub-agent (1-${MAX_SUBAGENT_TURNS}, default ${DEFAULT_SUBAGENT_MAX_TURNS}).`,
        },
      },
      required: ["tasks"],
      additionalProperties: false,
    },
    // 标记为只读：主 PermissionGate 对只读工具默认 allow，不需要用户确认。
    isReadOnly: true,
    // 工具内部自行管理并发（Promise.allSettled），不依赖外部编排。
    isConcurrencySafe: false,

    async run(input, context): Promise<ToolResult> {
      // 校验输入：空 tasks 返回空 batch，不视为错误。
      if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
        return {
          content: "No tasks provided.",
          metadata: { subagent: { count: 0, totalTokens: 0 } },
        };
      }

      // 超过并发上限时返回明确错误，主 Agent 据此调整分批策略。
      if (input.tasks.length > MAX_SUBAGENT_COUNT) {
        return {
          content: `Error: maximum ${MAX_SUBAGENT_COUNT} sub-agents per call, received ${input.tasks.length}.`,
          isError: true,
        };
      }

      // max_turns 校验：非法值返回明确错误，不静默 clamp 到默认值。
      let maxTurns: number | undefined;
      try {
        maxTurns = input.max_turns === undefined
          ? undefined
          : normalizeSubagentMaxTurns(input.max_turns);
      } catch (error) {
        return {
          content: `Error: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }

      // 校验每个 task 结构：模型输入不可信，不能依赖 TypeScript 类型确保字段存在。
      for (const [i, task] of input.tasks.entries()) {
        if (
          typeof task !== "object" ||
          task === null ||
          typeof task.description !== "string" ||
          task.description.trim() === ""
        ) {
          return {
            content: `Error: tasks[${i}].description must be a non-empty string.`,
            isError: true,
          };
        }
      }

      const descriptions = input.tasks.map((task) => task.description.trim());

      // 并发执行：Promise.allSettled 保证单个子 Agent 失败后其他任务仍继续。
      // v0.19：把主 turn 的 AbortSignal 穿透给每个子 Agent；中断时子循环停止。
      // context 在直接单测调用时可能缺省，用可选链兜底。
      const subagentOptions = {
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        signal: context?.signal,
      };
      const settled = await Promise.allSettled(
        descriptions.map((description) =>
          runner(description.slice(0, MAX_TASK_LENGTH), deps, subagentOptions),
        ),
      );

      // 将 Promise.allSettled 的结果归一化为 SubagentResult[]，保持输入顺序。
      const results: SubagentResult[] = settled.map((entry, i) =>
        entry.status === "fulfilled"
          ? entry.value
          : {
              task: descriptions[i],
              status: "error" as const,
              summary: "",
              filesAccessed: [],
              stats: { turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
              error: entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
            },
      );

      const totalTokens = results.reduce(
        (sum, r) => sum + r.stats.inputTokens + r.stats.outputTokens,
        0,
      );

      return {
        content: formatBatchResult(results),
        metadata: {
          subagent: {
            count: results.length,
            // 允许主 Agent 快速判断整体是否成功，而不必遍历全文。
            succeeded: results.filter((r) => r.status === "completed").length,
            failed: results.filter((r) => r.status === "error").length,
            totalTokens,
          },
        },
      };
    },
  };
}

/**
 * 把 SubagentResult 数组格式化为主 Agent 可消费的文本。
 *
 * 每个任务逐条列出，包含状态、摘要、文件列表、错误和统计，便于主 Agent
 * 在此基础上做交叉验证和最终汇总。不返回完整子 Agent 对话消息。
 */
function formatBatchResult(results: SubagentResult[]): string {
  const lines: string[] = [];
  for (const [i, result] of results.entries()) {
    lines.push(`[${i + 1}/${results.length}] ${truncateText(result.task, MAX_TASK_LENGTH)}`);
    lines.push(`  Status: ${result.status}`);
    if (result.summary) {
      const summary = truncateText(result.summary, MAX_SUMMARY_LENGTH);
      lines.push(`  Summary: ${summary}`);
    }
    if (result.filesAccessed.length > 0) {
      lines.push(`  Files: ${formatFiles(result.filesAccessed)}`);
    }
    if (result.error) {
      lines.push(`  Error: ${truncateText(result.error, MAX_ERROR_LENGTH)}`);
    }
    lines.push(`  Stats: ${result.stats.turns} turns, ${result.stats.toolCalls} tool calls, ${result.stats.inputTokens + result.stats.outputTokens} tokens`);
    lines.push("");
  }

  const content = lines.join("\n").trim();
  if (content.length <= MAX_BATCH_RESULT_LENGTH) return content;
  return content.slice(0, MAX_BATCH_RESULT_LENGTH) + "\n... [batch result truncated]";
}

/** 超过字符上限时截断，并显式标记，避免主 Agent 把省略内容误认为完整结果。 */
function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return value.slice(0, maxLength) + "... [truncated]";
}

/**
 * 文件列表同时限制条目数和总字符数。
 *
 * 条目数限制避免子 Agent 读取大量小文件后产生过长路径清单；字符限制防御少量
 * 超长路径。两种省略情况都会附带标记，让主 Agent 知道结果并不完整。
 */
function formatFiles(files: string[]): string {
  const unique = [...new Set(files)];
  const selected = unique.slice(0, MAX_FILES_PER_SUBAGENT);
  const omittedCount = unique.length - selected.length;
  const suffix = omittedCount > 0 ? ` ... [${omittedCount} more files omitted]` : "";
  return truncateText(selected.join(", "), MAX_FILES_TEXT_LENGTH) + suffix;
}