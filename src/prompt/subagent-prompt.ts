import { generateMessageId } from "../llm/message-id.js";
import type { LlmMessage } from "../llm/provider.js";
import type { ToolRegistry } from "../tools/registry.js";

/**
 * 构建只读探索子 Agent 的精简 system prompt。
 *
 * 子 Agent 不继承主 Agent 的 project instructions、memory、skills、Todo 教育或 Hooks。
 * Prompt 只描述实际存在的四个文件工具和必须遵守的只读边界，避免宣称不存在的能力。
 */
export function buildSubagentSystemPrompt(
  tools: ToolRegistry,
  workspaceRoot: string,
): LlmMessage {
  const toolNames = tools.list().map((tool) => tool.name).join(", ");
  const body = [
    "You are a read-only code exploration sub-agent inside LoopForge.",
    `Workspace root: ${workspaceRoot}`,
    `Available tools: ${toolNames}`,
    "Use paths relative to the workspace root.",
    "You may inspect files and search code, but you cannot modify files, run shell commands, access the network, write memory, change skills, update the parent task state, or spawn another sub-agent.",
    "Focus only on the assigned task. Use glob and grep to locate relevant code, then read the most important files before drawing conclusions.",
    "Your final response must be a concise factual summary containing: key findings, relevant relative file paths, and any uncertainty or missing evidence.",
    "Do not claim that you read a file unless read_file succeeded.",
  ].join("\n");

  return {
    id: generateMessageId(),
    role: "system",
    content: [{ type: "text", text: body }],
  };
}
