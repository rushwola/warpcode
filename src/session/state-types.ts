/**
 * 会话级状态访问接口（中立类型）。
 *
 * ─── 为什么需要这个文件 ──────────────────────────────────────────────
 *
 * 这个文件定义的是"会话内工具访问运行时状态"的最小接口集合，放在 session/ 下
 * 而不是 tools/ 或 todo/ 里，是为了打破模块依赖循环：
 *
 * - src/tools/types.ts（工具系统）需要知道"有一个 sessionState 可以访问会话状态"，
 *   但工具系统不应该反向依赖具体的业务功能模块（todo/plan/memory 等）
 * - src/todo/（todo 业务模块）需要实现具体的 TodoSessionState 读写逻辑，
 *   应该依赖中立的基础接口，而不是被 tools/ 反向依赖
 *
 * ─── 设计原则 ────────────────────────────────────────────────────────
 *
 * 1. **最小接口**：这里只放跨层访问会话状态必需的基础结构，不放业务逻辑
 * 2. **中立无业务**：字段名和类型不绑定 todo/plan/memory 等具体业务概念，
 *    具体业务模块通过子接口扩展（见 todo/types.ts 的 TodoSessionState）
 * 3. **可组合**：未来 Memory、Plan Mode、Subagent 等需要访问会话状态时，
 *    在这里扩展对应的窄接口，而不是让所有工具都依赖一个巨大的 Session 类型
 *
 * ─── 接口发展 ────────────────────────────────────────────────────────
 *
 * v0.9 只有 todo 状态读写；未来可以按相同模式扩展：
 * - memory?: { remember(key, value): void; recall(key): unknown }
 * - plan?: { getPlan(): PlanState; setPlan(state): void }
 * - agentId?: string （v0.14 subagent 时用于标识当前子 agent）
 */

/**
 * 会话内的 Todo 项（与 todo/types.ts 中的 TodoItem 保持结构一致）。
 *
 * 这里重复定义而不是从 todo/types.ts 导入，是故意的：
 * - tools/ 层需要知道 todo 项的结构来做类型约束，但 tools/ 层不应该反向依赖 todo/ 模块
 * - todo/types.ts 的 TodoItem 继承/复用这个类型，保持结构一致
 *
 * 重复三个字段的成本极低，但避免了 tools ← todo 的反向依赖，
 * 未来即使 todo 模块内部重构（如加优先级、subtask），这个基础结构保持稳定，
 * 不会拖累工具类型层。
 */
export type SessionTodoItem = {
  content: string;
  status: "pending" | "in_progress" | "completed";
  activeForm: string;
};

/**
 * 会话内的 Todo 状态访问接口。
 *
 * 工具（如 update_todo）通过 businessContext.sessionState.todos 访问这个接口，
 * 只能读写 todo 状态，不能访问 RunningSession 的其他能力（recordTurn/recordUsage 等）。
 */
export type SessionTodoState = {
  /** 获取当前 todo 列表（返回副本，外部修改不影响内部状态）。 */
  getTodos(): SessionTodoItem[];

  /** 设置新的 todo 列表（完全覆盖语义）。 */
  setTodos(items: SessionTodoItem[]): void;
};

/**
 * v1.0 MCP：会话级 deferred 工具加载状态。
 *
 * 只维护"本 session 哪些 MCP 工具已从 deferred 实体化"（loadedMcpTools 集合），
 * 搜索索引本身挂 runtime 级 McpRegistry（跨 session 复用），tool_search 工具经
 * 构造期注入的搜索入口访问，不在这里。
 */
export type McpSessionState = {
  /** 把一批工具名标记为已加载（幂等，结果即加载）。 */
  markLoaded(names: string[]): void;

  /** 返回当前已加载工具名（副本）。 */
  getLoaded(): string[];
};

/**
 * 会话级状态聚合接口。
 *
 * 每个字段都是可选的——只有相应功能启用时才会被注入。
 * ToolBusinessContext 里持有的就是这个类型。
 */
export type SessionState = {
  /** v0.9 Todo 任务状态读写接口。 */
  todos?: SessionTodoState;
  /** v1.0 MCP deferred 工具加载状态。 */
  mcp?: McpSessionState;
};
