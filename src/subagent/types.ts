import type { LlmProvider } from "../llm/provider.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { Workspace } from "../workspace/types.js";

/** 主 Agent 交给单个只读子 Agent 的任务。 */
export type SubagentTask = {
  /** 独立、明确、可以只靠读取代码完成的任务描述。 */
  description: string;
};

/** `run_subagent` 工具的模型输入。 */
export type RunSubagentInput = {
  /** 每个元素启动一个上下文隔离的只读子 Agent。 */
  tasks: SubagentTask[];
  /** 每个子 Agent 的最大 model round 数，默认 3，范围 1–10。 */
  max_turns?: number;
};

/** 创建子 Agent 所需的共享只读依赖。 */
export type SubagentDeps = {
  /** 主、子 Agent 可以共享无会话状态的 provider 实例。 */
  provider: LlmProvider;
  /** 子 Agent 默认使用与主 Agent 相同的模型（上游 API id）。 */
  model: string;
  /** 已解析的 context window，透传给 runAgent；缺省时 runAgent 回退到按 model 反查 provider。 */
  contextWindow?: number;
  /** 单次生成最大输出 token 数（model.limit.output），透传给 runAgent。 */
  maxOutputTokens?: number;
  /** 只从父注册表复制固定白名单中的 ToolDefinition。 */
  parentTools: ToolRegistry;
  /** 共享同一个路径安全工作区；读快照由每个子 Agent 独立持有。 */
  workspace: Workspace;
};

/** 单个子 Agent 的轻量执行统计。 */
export type SubagentStats = {
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
};

/** 单个子任务返回给主 Agent 的结构化结果。 */
export type SubagentResult = {
  task: string;
  status: "completed" | "max_turns" | "error" | "cancelled";
  /** 子 Agent 最后一条有文本的 assistant 消息。 */
  summary: string;
  /** 仅包含成功执行的 read_file 路径，不把搜索候选误称为已读取文件。 */
  filesAccessed: string[];
  stats: SubagentStats;
  error?: string;
};

/** 一次批量调用的聚合结果。 */
export type SubagentBatchResult = {
  results: SubagentResult[];
  totalTokens: number;
};
