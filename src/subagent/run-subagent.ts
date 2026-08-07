import { runAgent } from "../agent/run-agent.js";
import type { LlmToolCallContent } from "../llm/provider.js";
import { WarpcodeError } from "../utils/errors.js";
import { createReadOnlySubagentConfig, createSubagentRunInput } from "./config.js";
import { summarizeSubagentResult } from "./result-summary.js";
import type { SubagentDeps, SubagentResult } from "./types.js";

export const DEFAULT_SUBAGENT_MAX_TURNS = 3;
export const MAX_SUBAGENT_TURNS = 10;

/** 校验单个子 Agent 的 model round 上限，不静默修正无效输入。 */
export function normalizeSubagentMaxTurns(value: number | undefined): number {
  const maxTurns = value ?? DEFAULT_SUBAGENT_MAX_TURNS;
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > MAX_SUBAGENT_TURNS) {
    throw new WarpcodeError(
      `Subagent max_turns must be an integer between 1 and ${MAX_SUBAGENT_TURNS}.`,
    );
  }
  return maxTurns;
}

/**
 * 运行一个上下文隔离的只读子 Agent。
 *
 * 本函数只负责组装受限能力、调用共享 runAgent()，以及收集轻量统计；
 * 不实现第二套 ReAct 循环，也不把子 Agent 的中间 messages 写入主 session。
 */
export async function runSubagent(
  task: string,
  deps: SubagentDeps,
  options: { maxTurns?: number; signal?: AbortSignal } = {},
): Promise<SubagentResult> {
  if (typeof task !== "string" || task.trim() === "") {
    throw new WarpcodeError("Subagent task description must be a non-empty string.");
  }

  const maxTurns = normalizeSubagentMaxTurns(options.maxTurns);
  const config = createReadOnlySubagentConfig(deps, maxTurns);
  const runInput = createSubagentRunInput(task.trim(), config, deps);

  // v0.19：把主 turn 的 AbortSignal 穿透给子 Agent 的 runAgent。中断时子循环立即停止，
  // 丢弃未完成子轮次，摘要标注 cancelled（design §10 #7）。
  runInput.signal = options.signal;

  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  const pendingCalls = new Map<string, LlmToolCallContent>();
  const filesAccessed: string[] = [];

  runInput.callbacks = {
    onToolCall: (toolCall) => {
      toolCalls++;
      pendingCalls.set(toolCall.id, toolCall);
    },
    onToolResult: (toolResult) => {
      const call = pendingCalls.get(toolResult.toolCallId);
      if (call?.name !== "read_file" || toolResult.isError) return;

      const path = toolResult.metadata?.path;
      if (typeof path === "string" && path.trim() !== "") {
        filesAccessed.push(path);
      }
    },
    onUsage: (usage) => {
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
    },
  };

  const result = await runAgent(config, runInput);

  return summarizeSubagentResult(result, task.trim(), filesAccessed, {
    toolCalls,
    inputTokens,
    outputTokens,
  });
}
