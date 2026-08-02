/**
 * v0.14 Hooks：跨模块共享的数据模型。
 *
 * Runtime 在固定生命周期边界自动触发 Hook；配置加载、匹配、执行分别由
 * `config.ts`、`registry.ts`、`executor.ts` 负责。
 *
 * `rejected` 表示前置 Hook 拒绝当前动作，不是暂停等待；只有 PermissionGate 的
 * `permissionRequested` 流程会等待用户回应。
 */

/**
 * 支持的生命周期事件，也是 Hook 事件的单一真相来源。
 *
 * Model Round 指一次模型调用；User Turn 指一次用户消息的完整处理过程，可能包含
 * 多个 Model Round 和工具调用。`before*` 可拒绝尚未发生的动作，`after*` 只观察和记录。
 * `HookEvent` 从本数组推导，新增事件时只需修改这里。
 */
export const HOOK_EVENTS = [
  /** `assembleModelInput()` 完成后、模型请求发出前。 */
  "beforeModelRound",
  /** 模型 stream 正常消费完成并收集完 tool calls 后。 */
  "afterModelRound",
  /** PermissionGate 允许工具进入执行流程后、`prepare()`/`run()` 前。 */
  "beforeToolCall",
  /** ToolExecutor 返回结果后、结果写入 session log 和通知 UI 前。 */
  "afterToolCall",
  /** `edit_file` 或 `write_file` 成功提交后；常用于格式化和 lint。 */
  "afterFileWrite",
  /** bash 命令完成后；命令非零退出也属于“已完成”，仍会触发。 */
  "afterCommand",
  /** provider 或 agent loop 以错误状态结束时。 */
  "onError",
  /** 一次用户消息的历史和轮次状态落定后、`turnComplete` 事件前。 */
  "afterUserTurn",
] as const;

/**
 * 从运行时事件数组推导出的编译期联合类型。
 *
 * 等价于 `"beforeModelRound" | "afterModelRound" | ...`，但不再手工维护第二份列表。
 */
export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * Hook 链的控制策略。
 *
 * - `rejecting`：用于前置事件。任一 Hook 失败后停止执行后续 Hook，并拒绝当前动作。
 * - `observing`：用于后置事件。即使某个 Hook 失败，也继续执行后续 Hook 和 agent loop。
 *
 * 使用明确的字符串模式而不是 `blocking: boolean`，是为了避免把“拒绝当前动作”误解成
 * “阻塞线程或暂停等待”。
 */
export type HookExecutionMode = "rejecting" | "observing";

/**
 * 用户可在 `.agentloom/hooks.json` 中声明的命令 Hook。
 *
 * 这里只保存要运行的固定命令和超时时间。生命周期上下文不会插值进 `command`，
 * 而是以 JSON 写入子进程 stdin，避免路径、bash 命令或模型输入形成二次 shell injection。
 */
export type CommandHookConfig = {
  /** Discriminant；持久化配置当前只接受 command。 */
  type: "command";
  /** 交给 ShellProvider 执行的原始命令文本。 */
  command: string;
  /** 单次命令最长执行时间，单位毫秒；配置层限制在 1–60,000。 */
  timeout?: number;
};

/**
 * 由 AgentLoom 代码在运行时注册的进程内 callback Hook。
 *
 * callback 不允许写进 `.agentloom/hooks.json`：JSON 不能携带函数，实现也不能从项目目录
 * 动态加载任意 JavaScript。它主要为未来的内置校验或测试提供和 command Hook 相同的
 * 生命周期接口。
 */
export type CallbackHook = {
  /** Discriminant；注册表和执行器据此选择执行路径。 */
  type: "callback";
  /** 稳定、可读的名称，用于 Runtime 事件和 session 审计日志。 */
  name: string;
  /** callback 的执行上限；未设置时使用 HookExecutor 的默认值。 */
  timeout?: number;
  /**
   * 回调收到和 command stdin 等价的结构化上下文。
   * `rejected` 只有在 rejecting 模式下才会真正拒绝当前动作；observing 模式只记录失败。
   */
  callback(input: Record<string, unknown>): Promise<{
    rejected: boolean;
    reason?: string;
  }>;
};

/** HookExecutor 可执行的两种内部 Hook 定义。 */
export type Hook = CommandHookConfig | CallbackHook;

/**
 * 配置文件中的 matcher 分组。
 *
 * `match` 属于整个分组，而不是单个 command，避免同时存在 matcher-level 和 hook-level
 * 两套覆盖规则。工具相关事件会用工具名匹配；非工具事件不传工具名，因此执行该事件下
 * 的全部分组。
 */
export type HookMatcher = {
  /**
   * 可选工具名匹配器：
   * - 缺省或空字符串：匹配所有工具
   * - `edit_file|write_file`：pipe 分隔的多个精确工具名
   * - `^.*_file$`：带首尾锚点的正则
   * - 其他字符串：单个精确工具名
   */
  match?: string;
  /** 按数组顺序串行执行；顺序就是用户声明的执行顺序。 */
  hooks: CommandHookConfig[];
};

/** `.agentloom/hooks.json` 经过严格校验后的内存结构。 */
export type HooksConfig = {
  /** 每种事件都可省略；省略表示该生命周期边界没有项目 Hook。 */
  hooks?: Partial<Record<HookEvent, HookMatcher[]>>;
};

/**
 * 注册表内部条目。
 *
 * `match` 与 HookDefinition 分开保存，使 callback Hook 和 command Hook 共享匹配规则，
 * 同时保持持久化 CommandHookConfig 的数据模型足够简单。
 */
export type RegisteredHook = {
  /** 实际可执行定义。 */
  hook: Hook;
  /** 从 matcher 分组或运行时注册参数获得的工具名过滤条件。 */
  match?: string;
  /**
   * `project` 来自 hooks.json，需要 workspace 信任；
   * `runtime` 是当前进程代码注册的 callback，不出现在项目命令信任摘要中。
   */
  source: "project" | "runtime";
};

/**
 * 一次 Hook 执行的轻量结果。
 *
 * 该结构会通过 `RuntimeEvents.hookExecuted` 发送给 CLI/TUI。为了避免泄露大量输出，
 * 它只包含控制结果和简短错误；stdout/stderr 的脱敏预览保存在 HookExecutionLog 中。
 */
export type HookExecutionResult = {
  /** 触发本次执行的生命周期事件。 */
  event: HookEvent;
  /** command 的脱敏文本，或 callback 的稳定名称。 */
  hookName: string;
  /** 从启动到结束的墙钟耗时，单位毫秒。 */
  durationMs: number;
  /** command 进程正常结束时的退出码；spawn 失败或超时可能没有值。 */
  exitCode?: number;
  /** 已脱敏的失败原因。 */
  error?: string;
  /**
   * 是否拒绝了当前动作。
   * observing 模式始终为 false，即使 Hook 自身执行失败。
   */
  rejected: boolean;
};

/**
 * 写入 session JSONL 的 Hook 审计记录。
 *
 * 这是持久化事件，不会被 `rebuildMessages()` 加入 LLM 对话历史；session replay 只展示摘要，
 * 也绝不会重新执行 Hook。
 */
export type HookExecutionLog = {
  /** 单次执行标识，便于在长会话日志中关联排查。 */
  hookId: string;
  /** 触发点。 */
  hookEvent: HookEvent;
  /** command 脱敏文本或 callback 名称。 */
  hookName: string;
  /** command Hook 的脱敏命令；callback Hook 没有该字段。 */
  command?: string;
  /** 实际注册的 matcher，便于解释为什么这个 Hook 被触发。 */
  matcher?: string;
  /** 执行开始时间（ISO 8601）。 */
  startedAt: string;
  /** 执行耗时，单位毫秒。 */
  durationMs: number;
  /**
   * - success：Hook 正常成功
   * - failed：Hook 自身失败，但未拒绝当前动作（通常是 observing 模式）
   * - rejected：rejecting 模式中拒绝了当前动作
   * - timeout：达到执行上限并触发进程树终止/回调超时
   */
  outcome: "success" | "failed" | "rejected" | "timeout";
  /** command 正常结束时的退出码。 */
  exitCode?: number;
  /** stdout 经 64KiB 收集上限、secret 脱敏后保留的短预览。 */
  stdoutPreview?: string;
  /** stderr 经 64KiB 收集上限、secret 脱敏后保留的短预览。 */
  stderrPreview?: string;
};

/**
 * 一次生命周期事件下整条 Hook 链的执行结果。
 *
 * Runtime 使用 `logs` 写 session JSONL，用 `results` 发 UI 事件，用 `rejected/reason`
 * 决定前置动作是否继续；`executedCount` 用于判断 afterFileWrite 是否真的运行过格式化器，
 * 从而决定是否清除 ReadTracker 快照。
 */
export type HookBatchResult = {
  /** rejecting 模式中是否有 Hook 拒绝当前动作。 */
  rejected: boolean;
  /** 第一个拒绝动作的 Hook 给出的脱敏原因。 */
  reason?: string;
  /** 按实际执行顺序排列的轻量结果。 */
  results: HookExecutionResult[];
  /** 与 results 一一对应的持久化审计记录。 */
  logs: HookExecutionLog[];
  /** 实际执行数量；没有匹配项时为 0。 */
  executedCount: number;
};
