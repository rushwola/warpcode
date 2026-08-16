import type { LlmMessage, LlmToolCallContent, LlmToolResultContent, LlmUsage } from "../llm/provider.js";
import type { HookExecutionLog } from "../hooks/types.js";
import type { PermissionMode } from "../permissions/types.js";
import type { TodoItem } from "../working-memory/todo/types.js";
import { writeSessionMetadata } from "../persistence/session-metadata.js";
import type { SessionLog } from "../persistence/session-log.js";

/**
 * 运行中的会话上下文。
 *
 * 职责：持有会话运行时的可变状态，封装所有持久化写入操作。
 * 这是 Agent 层唯一的持久化统一入口。
 *
 * 为什么单独一个类：
 * 1. ✅ 状态内聚：turnCount / totalUsage / todos / sessionLog 统一持有
 * 2. ✅ 业务封装：所有写入操作都是明确的业务行为
 * 3. ✅ 可测试：纯业务逻辑，不依赖终端交互
 * 4. ✅ 架构清晰：CLI 层只调用业务方法，不直接写持久化
 *
 * 架构位置：Agent 层的"会话上下文对象"，与 manager.ts 互补：
 * - manager.ts = 无状态工厂 + 查询服务
 * - RunningSession = 有状态运行时上下文 + 统一写入入口
 */
export class RunningSession {
  private turnCount: number;
  private totalUsage: LlmUsage;

  /**
   * v0.21：待刷盘的模型元数据。
   *
   * 用户在下拉里切模型只往 JSONL append 一条审计事件（便宜），不立刻重写 metadata 文件；
   * 把最新的 provider/model/modelRef 暂存在这里，等 recordTurn()（每轮结束必然写一次
   * metadata）时顺带 flush，避免每点一下下拉就整文件重写。JSONL 里的 model_switched
   * 才是 resume 的真相源，metadata 里的模型字段仅供会话列表展示，晚一拍完全可接受。
   */
  private pendingModelMeta:
    | { provider: string; model: string; modelRef: string }
    | undefined;

  /**
   * v0.9 新增：当前会话的 Todo 状态。
   *
   * 存内存中，不写入单独文件：
   * - update_todo 的 tool_call 已由 recordToolCall 天然写入 session log
   * - resume 时通过 extractTodosFromMessages 从 messages 反向扫描恢复
   * - Todo 是"会话内任务状态"，生命周期等同会话，不需要跨会话持久化
   */
  private todos: TodoItem[];

  /**
   * v1.0 MCP：本会话已从 deferred 实体化的 MCP 工具全名集合。
   *
   * 与会话生命周期一致（不跨会话复用），但跨 turn 保持：tool_search 把命中的工具
   * 名 mark 进来，后续每轮 assembler 据此把完整 schema 导出给模型。只进不出，除非
   * server 被移除/断连（由 unloadMcpToolsByPrefix 清理）。存在 RunningSession 上，
   * 裁剪后由 assembler 重新注入，因此不需要改动 trimmer 元数据（同 todo 模式）。
   */
  private loadedMcpTools: Set<string>;

  constructor(
    public readonly sessionId: string,
    /** 会话日志写入器，所有事件写入统一入口 */
    public readonly sessionLog: SessionLog,
    initialTurnCount: number,
    initialUsage: LlmUsage,
    /**
     * 会话工作目录（必填）。持久化写入（session metadata）需要它来定位
     * `.warpcode/sessions/`。不持久化到 metadata 本身。
     *
     * 必填：在 VSCode 扩展宿主等环境里，process.cwd() 是 "/" 而非用户的
     * workspace，不允许 fallback 到 process.cwd()。
     */
    private readonly cwd: string,
    /**
     * v0.9 新增：resume 场景下从历史 messages 恢复的初始 todo 列表。
     *
     * 新建会话时不传，默认为空数组；恢复会话时由 manager.ts 调用
     * extractTodosFromMessages 提取后传入。
     */
    initialTodos?: TodoItem[],
    /**
     * v1.0 MCP：resume 场景下从 session metadata 恢复的、已加载 MCP 工具名。
     *
     * 新建会话不传（空集）。恢复时 manager 读出名单后还需按"工具仍在 ToolRegistry
     * 且 server 在线"过滤，再传入；这里只负责持有，不做有效性判断。
     */
    initialLoadedMcpTools?: string[],
  ) {
    this.turnCount = initialTurnCount;
    this.totalUsage = { ...initialUsage };
    this.todos = initialTodos ? [...initialTodos] : [];
    this.loadedMcpTools = new Set(initialLoadedMcpTools ?? []);
  }

  // ========================================================================
  // Todo 状态管理（v0.9 新增）
  // ========================================================================

  /**
   * 获取当前 todo 列表（只读副本）。
   *
   * 返回副本防止外部代码直接 mutate 内部数组。
   * 注入 context、UI 展示、resume 初始化都通过这个方法读取。
   */
  getTodos(): TodoItem[] {
    return [...this.todos];
  }

  /**
   * 设置新的 todo 列表（完全覆盖语义）。
   *
   * update_todo 工具调用这个方法替换整个列表；不做增量修改。
   *
   * 注意：这个方法**不写 session log**——update_todo 的 tool_call
   * 已经由 run-agent.ts 中的 recordToolCall 自动记录，Todo 状态
   * 可以在 resume 时从 tool_call 反向恢复，不需要额外持久化。
   */
  setTodos(items: TodoItem[]): void {
    this.todos = [...items];
  }

  // ========================================================================
  // MCP deferred 工具加载状态（v1.0 新增）
  // ========================================================================

  /**
   * 返回本会话已加载的 MCP 工具全名（副本数组）。
   *
   * assembler 每轮用这个集合决定哪些 deferred 工具导出完整 schema。
   */
  getLoadedMcpTools(): string[] {
    return [...this.loadedMcpTools];
  }

  /**
   * 把一批工具名标记为已加载（结果即加载，幂等）。
   *
   * tool_search 命中后调用；模型随后即可看到完整 inputSchema。
   */
  markMcpToolsLoaded(names: string[]): void {
    for (const name of names) this.loadedMcpTools.add(name);
  }

  /**
   * 按工具名前缀卸载一批已加载 MCP 工具。
   *
   * server 被移除/断连/禁用时调用：前缀形如 `mcp__<normalizedName>`，
   * 该 server 的所有工具（无论加载与否）都从会话集合里清掉，避免下一轮
   * assembler 导出一个已不存在的工具名（registry 侧也会同步 unregister）。
   * 返回被移除的名字列表，供调用方审计/事件。
   */
  unloadMcpToolsByPrefix(prefix: string): string[] {
    // 用 `${prefix}__` 作边界，和 ToolRegistry.unregisterByPrefix 一致，避免
    // `mcp__gh` 误删 `mcp__gharchive__x`。
    const marker = `${prefix}__`;
    const removed: string[] = [];
    for (const name of this.loadedMcpTools) {
      if (name.startsWith(marker)) {
        removed.push(name);
        this.loadedMcpTools.delete(name);
      }
    }
    return removed;
  }

  // ========================================================================
  // 业务统计方法（写入 metadata）
  // ========================================================================

  /**
   * 记录一轮对话完成。
   *
   * 业务行为：用户输入 + 模型响应 = 一轮对话。
   * 自动更新 turnCount 和 lastActiveAt 到 metadata。
   */
  async recordTurn(): Promise<void> {
    this.turnCount++;
    await writeSessionMetadata(this.sessionId, {
      turnCount: this.turnCount,
      lastActiveAt: new Date().toISOString(),
      // 顺带把本轮期间切换的模型 flush 到 metadata（见 pendingModelMeta 说明）。
      ...(this.pendingModelMeta ?? {}),
      // v1.0 MCP：每轮顺带持久化已加载工具集合，使 resume 后能恢复 deferred 加载状态。
      loadedMcpTools: this.getLoadedMcpTools(),
    }, { cwd: this.cwd });
    this.pendingModelMeta = undefined;
  }

  /**
   * 记录一次模型请求的 token 用量。
   *
   * 业务行为：每次模型 streaming 完成后触发，累计用量到 metadata。
   * 立即写入持久化，避免崩溃导致数据丢失。
   */
  async recordUsage(usage: LlmUsage): Promise<void> {
    this.totalUsage.inputTokens += usage.inputTokens;
    this.totalUsage.outputTokens += usage.outputTokens;
    this.totalUsage.totalTokens += usage.totalTokens;
    await writeSessionMetadata(this.sessionId, {
      usage: this.totalUsage,
    }, { cwd: this.cwd });
  }

  // ========================================================================
  // 事件记录方法（写入 session log）
  // ========================================================================

  /**
   * 记录一条 LLM 消息到会话日志。
   *
   * 包括用户消息、助手消息、工具结果消息等。
   */
  async recordMessage(message: LlmMessage): Promise<void> {
    await this.sessionLog.write({ type: "message", message });
  }

  /**
   * 批量记录多条 LLM 消息到会话日志。
   *
   * 用于一轮对话完成后，一次性写入所有新增消息。
   */
  async recordMessages(messages: LlmMessage[]): Promise<void> {
    for (const message of messages) {
      await this.sessionLog.write({ type: "message", message });
    }
  }

  /**
   * 记录工具调用开始事件。
   *
   * 用于调试和会话回放，展示工具执行过程。
   */
  async recordToolCall(toolCall: LlmToolCallContent): Promise<void> {
    await this.sessionLog.write({ type: "tool_call", toolCall });
  }

  /**
   * 记录工具执行结果事件。
   *
   * 用于调试和会话回放，展示工具执行结果。
   */
  async recordToolResult(toolResult: LlmToolResultContent): Promise<void> {
    await this.sessionLog.write({ type: "tool_result", toolResult });
  }

  /**
   * 记录一次 Hook 执行。
   *
   * Hook 日志用于审计和 replay，但不属于对话消息；resume 时 `rebuildMessages()` 会自然跳过。
   */
  async recordHookExecution(execution: HookExecutionLog): Promise<void> {
    await this.sessionLog.write({ type: "hook_execution", execution });
  }

  // ── v1.0 MCP 审计记录 ────────────────────────────────────────────────
  // 这些事件都不进入 LLM 上下文（session-reader 只重建 message 事件），只用于
  // replay 时间线和问题排查。由 AgentRuntime 在桥接 registry 监听者时调用。

  async recordMcpConnect(input: {
    serverId: string;
    status: string;
    transport: "stdio" | "http";
    error?: string;
  }): Promise<void> {
    await this.sessionLog.write({ type: "mcp_connect", ...input });
  }

  async recordMcpDisconnect(serverId: string, reason: string): Promise<void> {
    await this.sessionLog.write({ type: "mcp_disconnect", serverId, reason });
  }

  async recordMcpToolCall(input: {
    serverId: string;
    toolName: string;
    args: Record<string, unknown>;
    isError?: boolean;
    resultPreview?: string;
  }): Promise<void> {
    await this.sessionLog.write({ type: "mcp_tool_call", ...input });
  }

  async recordMcpResourceRead(serverId: string, uri: string): Promise<void> {
    await this.sessionLog.write({ type: "mcp_resource_read", serverId, uri });
  }

  async recordMcpError(serverId: string, message: string, kind?: string): Promise<void> {
    await this.sessionLog.write({ type: "mcp_error", serverId, message, kind });
  }

  async recordMcpAuth(
    serverId: string,
    phase: "started" | "succeeded" | "failed" | "refreshed",
    message?: string,
  ): Promise<void> {
    await this.sessionLog.write({ type: "mcp_auth", serverId, phase, message });
  }

  async recordMcpTrust(serverId: string, decision: "trusted" | "untrusted" | "denied"): Promise<void> {
    await this.sessionLog.write({ type: "mcp_trust", serverId, decision });
  }

  async recordMcpElicitation(serverId: string, action: "accept" | "decline" | "cancel"): Promise<void> {
    await this.sessionLog.write({ type: "mcp_elicitation", serverId, action });
  }

  /**
   * v0.16.1：记录一次权限模式切换（进入/退出 Plan Mode 等）。
   *
   * 这类事件不属于对话消息，resume 时由 manager 扫描最后一条 permission_mode_change
   * 的 `to` 来恢复 PermissionGate 模式。reason 标记切换来源（user_command / tool_call /
   * plan_approved），便于 replay 展示和审计。
   */
  async recordModeChange(from: PermissionMode, to: PermissionMode, reason: string): Promise<void> {
    await this.sessionLog.write({ type: "permission_mode_change", from, to, reason });
  }

  /**
   * v0.19：记录一次 turn 开始边界。
   *
   * 不属于对话消息，resume 时 session-reader 只重建 message 事件会自然跳过。
   * 仅供 replay/审计定位 turn 边界，与 turnStarted runtime 事件一一对应。
   */
  async recordTurnStarted(turnId: string): Promise<void> {
    await this.sessionLog.write({ type: "turn_started", turnId });
  }

  /**
   * v0.19：记录一次 turn 被中断后收敛回 idle 的边界。
   *
   * 中断产生的合成 cancelled tool_result 以 message 事件单独写入（保证 resume 合法），
   * 这里只记录中断本身的审计标记，不携带消息内容。
   */
  async recordTurnAborted(turnId: string, reason: string): Promise<void> {
    await this.sessionLog.write({ type: "turn_aborted", turnId, reason });
  }

  /**
   * v0.21：记录一次会话级模型切换。
   *
   * 只往 JSONL append 一条 model_switched 审计事件（resume 时取最后一条恢复模型选择），
   * 并把最新模型暂存为 pendingModelMeta，等本轮 recordTurn() 顺带 flush 到 metadata。
   * 不在每次切换时整文件重写 metadata——下拉快速切换会产生多次调用，append JSONL 便宜得多。
   * reason 标记来源（user_command / persisted / resumed）。
   */
  async recordModelSwitch(input: {
    ref: string;
    providerId: string;
    modelId: string;
    reason: string;
  }): Promise<void> {
    await this.sessionLog.write({
      type: "model_switched",
      ref: input.ref,
      providerId: input.providerId,
      modelId: input.modelId,
      reason: input.reason,
    });
    this.pendingModelMeta = {
      provider: input.providerId,
      model: input.modelId,
      modelRef: input.ref,
    };
  }

  /**
   * 把待刷盘的模型元数据立刻写盘。
   *
   * 供 runtime 关闭（dispose/close）时调用：用户可能切了模型但没再发一轮就关掉，
   * 此时没有 recordTurn 来 flush，这里兜底把最新模型写进 metadata，保证会话列表展示正确。
   * 无 pending 时是空操作。
   */
  async flushPendingModelMeta(): Promise<void> {
    if (!this.pendingModelMeta) return;
    const meta = this.pendingModelMeta;
    this.pendingModelMeta = undefined;
    await writeSessionMetadata(this.sessionId, {
      ...meta,
      loadedMcpTools: this.getLoadedMcpTools(),
    }, { cwd: this.cwd });
  }

  // ========================================================================
  // 只读访问器
  // ========================================================================

  /**
   * 获取当前轮数统计（只读）。
   *
   * 用于 CLI 展示或调试。
   */
  get currentTurnCount(): number {
    return this.turnCount;
  }

  /**
   * 获取当前累计用量（只读）。
   *
   * 用于 CLI 展示或调试。
   */
  get currentUsage(): LlmUsage {
    return { ...this.totalUsage };
  }
}
