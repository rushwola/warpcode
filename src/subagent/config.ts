import type { AgentConfig, AgentRunInput } from "../agent/agent-config.js";
import { generateMessageId } from "../llm/message-id.js";
import { PermissionGate } from "../permissions/gate.js";
import type { PermissionPolicy, ResolvedPermissionRule } from "../permissions/types.js";
import { buildSubagentSystemPrompt } from "../prompt/subagent-prompt.js";
import { ToolExecutor } from "../tools/executor.js";
import { ReadTracker } from "../tools/read-tracker.js";
import { createReadOnlyToolRegistry, READONLY_TOOL_WHITELIST } from "./tool-filter.js";
import type { SubagentDeps } from "./types.js";

/** 为子 Agent 构造不可交互、只允许四个文件工具的权限策略。 */
function createReadOnlyPermissionPolicy(): PermissionPolicy {
  const rules: ResolvedPermissionRule[] = READONLY_TOOL_WHITELIST.map((tool) => ({
    tool,
    behavior: "allow",
    source: "default",
  }));
  return { mode: "dontAsk", rules };
}

/**
 * 构造一个只读探索子 Agent 的稳定组成。
 *
 * 每次调用都创建独立 ToolRegistry、PermissionGate 和 ToolExecutor。父注册表只作为
 * ToolDefinition 的来源，后续对父注册表的修改不会改变当前子 Agent 的可见工具集合。
 */
export function createReadOnlySubagentConfig(
  deps: SubagentDeps,
  maxTurns: number,
): AgentConfig {
  const tools = createReadOnlyToolRegistry(deps.parentTools);
  const permissionGate = new PermissionGate(createReadOnlyPermissionPolicy());

  return {
    provider: deps.provider,
    model: deps.model,
    contextWindow: deps.contextWindow,
    maxOutputTokens: deps.maxOutputTokens,
    maxTurns,
    tools,
    toolExecutor: new ToolExecutor(tools, permissionGate),
  };
}

/**
 * 构造一次上下文隔离的子 Agent 运行输入。
 *
 * ReadTracker 和消息数组每次重新创建；不传 RunningSession、callbacks 或 hooks，确保
 * 子过程不会写入主 session、Todo 或触发项目 Hook。调用方可在返回值上追加本地统计 callbacks。
 */
export function createSubagentRunInput(
  task: string,
  config: AgentConfig,
  deps: SubagentDeps,
): AgentRunInput {
  const systemPrompt = buildSubagentSystemPrompt(config.tools, deps.workspace.root);

  return {
    messages: [
      systemPrompt,
      {
        id: generateMessageId(),
        role: "user",
        content: [{ type: "text", text: task }],
      },
    ],
    toolExecutionContext: {
      businessContext: {
        workspace: deps.workspace,
        readTracker: new ReadTracker(),
      },
      // 白名单工具不应触发确认；如果未来策略或工具定义漂移，安全兜底是拒绝。
      requestPermission: async () => ({ status: "rejected" }),
    },
  };
}
