import type {
  JsonSchema,
  LlmToolCallContent,
  LlmToolDefinition,
  LlmToolResultContent,
} from "../llm/provider.js";
import type { PermissionPrompt, PermissionPromptResult } from "../permissions/types.js";
import type { SessionState } from "../session/state-types.js";
import type { Workspace } from "../workspace/types.js";
import type { ReadTracker } from "./read-tracker.js";

/**
 * 工具执行时由 harness 注入的运行时上下文。
 *
 * v0.2 只包含 workspace，因为当前唯一真实工具 read_file 只需要访问工作区文件。
 * 后续可以继续加入 sessionLog、permissionGate、abortSignal、logger 等能力。
 */
export type ApprovalStatus = "approved" | "rejected" | "not_requested";

/**
 * 工具业务上下文。
 *
 * 这个上下文只包含具体工具执行业务逻辑所需的依赖，例如 workspace 文件访问和 read 快照。
 * 它刻意不包含 requestPermission / readline 等用户交互能力：在 v0.5 two-phase 架构中，
 * 权限确认由 ToolExecutor 统一编排，工具只负责 prepare / run / commit 的业务逻辑。
 */
export type ToolBusinessContext = {
  /** workspace 负责 path safety、文件读写和工作区边界。 */
  workspace: Workspace;

  /**
   * 当前 session 内的完整 read_file 快照记录。
   *
   * 写入工具通过它实现”编辑前必须完整读取”和 staleness check。
   */
  readTracker: ReadTracker;

  /**
   * 会话级状态访问接口（v0.9 新增，用于 update_todo 等内部状态工具）。
   *
   * 这是一个聚合接口，包含 todos 等子状态。具体业务工具通过相应的子字段访问，
   * 不需要关心其他子状态。tools/ 层只知道 SessionState 的中立结构，不反向依赖
   * todo/ 等具体业务模块——这样避免了模块循环依赖。
   *
   * 普通文件/网络工具不需要关心这个字段，只有 harness 内部状态工具会使用。
   */
  sessionState?: SessionState;

  /**
   * v0.19：当前 turn 的中断信号（按 turn 注入，不属于 bootstrap 静态依赖）。
   *
   * runtime 在 sendUserMessage 时把 current.signal spread 进 businessContext，
   * 因此 signal 流到 tool.run / tool.prepare / preparedAction.commit 三处。
   * ToolExecutor 经 context.businessContext.signal 自用（权限等待的中断）。
   *
   * 工具按可中断性响应：
   * - 可中断长任务（bash / web_fetch / web_search / run_subagent）：监听 abort，立即终止。
   * - 瞬时只读工具（read_file 等）：signal 到达时通常已完成，真实结果保留。
   * - 已提交副作用的工具（edit/write/write_memory）：abort 前已落盘的不回滚，如实记录真实结果。
   */
  signal?: AbortSignal;

  /**
   * v1.2：项目文件索引的窄查询接口（find_file 工具用）。
   *
   * 刻意定义为最小结构，而不是直接引用 ProjectIndexService 类，避免 tools/ 层反向依赖
   * project-index/ 模块。未启用 projectIndex 功能时该字段为 undefined，find_file 工具
   * 也不会被注册，因此工具内可假定它存在。
   */
  projectIndex?: ProjectIndexSearcher;
};

/**
 * find_file 工具所需的最小索引能力（由 ProjectIndexService 实现）。
 *
 * 结果只暴露路径与分数，不暴露内部位图/数组；positions 供 UI 高亮命中字符。
 */
export type ProjectIndexSearcher = {
  search(
    query: string,
    options?: {
      limit?: number;
      extension?: string;
      directory?: string;
      includeDirectories?: boolean;
    },
  ): {
    results: Array<{ path: string; score: number; positions: number[] }>;
    partial: boolean;
    readyCount: number;
    totalCount: number;
  };
  /**
   * v1.2.1：取某路径的归一化 frecency 权重（0..1）。
   * grep 排序层用此字段把"用户最近看过/写过"的文件排前面。
   * 不存在或未启动返回 0。
   */
  getFrecency(path: string, now?: number): number;
};

export type ToolExecutionContext = {
  /** 传给具体工具的业务上下文，不包含用户交互能力。 */
  businessContext: ToolBusinessContext;

  /**
   * 通用权限交互入口。
   *
   * v0.5 的 two-phase 架构中，只有 ToolExecutor 调用它；具体工具只负责 prepare / commit，
   * 不直接询问用户。
   */
  requestPermission(prompt: PermissionPrompt): Promise<PermissionPromptResult>;

  /**
   * v0.14：工具执行边界的窄 Hook 接口。
   *
   * Hook 在 PermissionGate 已允许工具进入执行流程后调用，只能增加限制，不能把 deny
   * 改成 allow，也不能跳过 prepared-action 的二次权限检查。把接口放在执行控制上下文，
   * 而不是 ToolBusinessContext，是为了避免具体工具感知 Hook 编排。
   */
  hooks?: {
    beforeToolCall(input: {
      toolCall: LlmToolCallContent;
      isReadOnly: boolean;
    }): Promise<{ rejected: boolean; reason?: string }>;
  };
};

/** 兼容既有命名：工具业务逻辑接收的上下文。 */
export type ToolContext = ToolBusinessContext;

/**
 * 工具自己的内部执行结果。
 *
 * 这个类型属于工具层，不直接等同于回灌给 LLM 的 tool_result content block。
 * ToolExecutor 会把 ToolResult 包装成 LlmToolResultContent，并补上 toolCallId。
 */
export type ToolResult = {
  content: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
};

/**
 * 文件写入后的副作用钩子（v1.1：LSP 诊断注入）。
 *
 * edit_file / write_file 在成功落盘、updateAfterWrite 之后、return 之前调用它。
 * 钩子收到已写入文件的绝对路径和最新内容，返回一段要追加到 ToolResult.content 的文本
 * （如 `<diagnostics>` 块）；返回 undefined 表示无追加。
 *
 * 约束：钩子必须 try/catch 内部所有错误，绝不能让诊断/索引等副作用导致编辑本身失败；
 * 也必须尊重 ctx.signal（中断时尽快返回）。tools 层不 import lsp，具体实现由 bootstrap 注入。
 */
export type FileWrittenHandler = (
  file: { path: string; content: string },
  ctx: ToolContext,
) => Promise<string | undefined>;

/**
 * 工具 prepare 阶段生成的可确认动作。
 *
 * prepare 可以读取文件、校验输入、生成 diff / command preview，但不能提交副作用；
 * 真正写文件或执行命令的动作必须放在 commit 中，由 ToolExecutor 在权限通过后调用。
 */
export type PreparedToolAction = {
  /** 展示给用户和 PermissionGate 的确认信息。 */
  prompt: PermissionPrompt;

  /** prepare 阶段产生的调试信息，供 session log、UI 或测试使用。 */
  metadata?: Record<string, unknown>;

  /** 真正提交副作用，只有权限允许或用户确认后才能调用。 */
  commit(): Promise<ToolResult>;
};

/**
 * harness 内部可执行工具定义。
 *
 * ToolDefinition 比 LlmToolDefinition 更丰富：它不仅包含给模型看的 name / description /
 * inputSchema，还包含执行函数和工具元信息。模型只会看到从它投影出来的 LlmToolDefinition。
 */
export type ToolDefinition<Input = unknown> = {
  name: string;
  description: string;
  inputSchema: JsonSchema;

  /** 是否只读。v0.2 只做标记，后续工具编排可据此并发执行只读工具。 */
  isReadOnly: boolean;

  /** 是否可安全并发。v0.2 只做标记，后续工具编排再使用。 */
  isConcurrencySafe: boolean;

  /**
   * v1.0 MCP：标记为 deferred 工具。
   *
   * deferred 工具默认**不**出现在模型请求的 tools 数组里，只在延迟清单段列名；
   * 模型通过 `tool_search` 加载后，工具名进入会话级 loaded 集合，下一轮才以完整
   * schema 导出。非 deferred 工具始终导出。内置工具不设此字段（等同 false）。
   */
  deferred?: boolean;

  /**
   * v1.0 MCP：工具被 server 标注为破坏性（destructiveHint=true）。
   *
   * 权限门据此**始终强制确认**，即使在 bypassPermissions 下也不静默放行
   * （与 write_memory / dangerous bash 同属硬安全护栏）。内置工具不设此字段。
   */
  destructive?: boolean;

  /**
   * v1.0 MCP：工具所属 server 的配置 id（仅 MCP 投影工具设置）。
   *
   * 供权限门做"本会话信任该 server 的全部工具"粒度放行，以及 UI 展示来源。
   */
  mcpServerId?: string;

  /**
   * 可选预执行阶段。
   *
   * 有副作用且需要 preview 的工具应实现 prepare，返回 PreparedToolAction；prepare 不应写文件
   * 或执行命令，只负责生成可确认的候选动作。
   */
  prepare?(input: Input, context: ToolContext): Promise<PreparedToolAction>;

  /** 具体工具自己的运行逻辑。只读工具通常只需要实现 run。 */
  run?(input: Input, context: ToolContext): Promise<ToolResult>;
};

/**
 * 把内部可执行工具定义投影成 LLM 可见的工具 schema。
 *
 * 这里刻意丢弃 run、isReadOnly、isConcurrencySafe 等内部字段，避免把 harness 执行细节
 * 暴露给模型或 provider adapter。
 */
export function toLlmToolDefinition(tool: ToolDefinition): LlmToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

export type { JsonSchema, LlmToolCallContent, LlmToolResultContent };
