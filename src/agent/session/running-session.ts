import type { LlmMessage, LlmToolCallContent, LlmToolResultContent, LlmUsage } from "../../llm/provider.js";
import { writeSessionMetadata } from "../../persistence/session-metadata.js";
import type { SessionLog } from "../../persistence/session-log.js";

/**
 * 运行中的会话上下文。
 *
 * 职责：持有会话运行时的可变状态，封装所有持久化写入操作。
 * 这是 Agent 层唯一的持久化统一入口。
 *
 * 为什么单独一个类：
 * 1. ✅ 状态内聚：turnCount / totalUsage / sessionLog 统一持有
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

  constructor(
    public readonly sessionId: string,
    /** 会话日志写入器，所有事件写入统一入口 */
    public readonly sessionLog: SessionLog,
    initialTurnCount: number,
    initialUsage: LlmUsage,
  ) {
    this.turnCount = initialTurnCount;
    this.totalUsage = { ...initialUsage };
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
    });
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
    });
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
