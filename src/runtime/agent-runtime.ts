/**
 * AgentRuntime：harness 对外的唯一契约层。
 *
 * 封装整个 agent 会话的生命周期、消息状态、事件分发、权限流程。
 * 交互入口（CLI/Web/TUI/IDE）只通过这个类与内核交互，不直接 import 任何内部模块。
 *
 * 职责：
 * - 持有对话历史（不含静态 system prompt）
 * - 协调 runAgent 调用和消息持久化
 * - 把 runAgent 的 callbacks 转为多播 runtime 事件
 * - 权限请求通过 permissionRequested 事件暴露给 UI，UI 决定如何应答
 * - 提供状态查询方法（messages/todos/usage/turnCount）
 *
 * 不负责：
 * - 不做任何渲染/IO（那是 CLI/Web 层的事）
 * - 不直接创建 readline 或 stdout/stderr
 */

import { generateMessageId } from "../llm/message-id.js";
import type { LlmMessage, LlmUsage } from "../llm/provider.js";
import { runAgent } from "../agent/run-agent.js";
import type { AppDependencies } from "./bootstrap.js";
import type { RunningSession } from "../session/running-session.js";
import { writeSessionMetadata } from "../persistence/session-metadata.js";
import type { ToolExecutionContext } from "../tools/types.js";
import type { TodoItem } from "../working-memory/todo/types.js";
import type { LoadedProjectInstructions } from "../memory/instructions/types.js";
import type { LoadedMemory, MemoryEntry } from "../memory/episodic/types.js";
import type { ActiveSkill, SkillListEntry } from "../memory/skills/types.js";
import { buildStaticSystemPrompt } from "../prompt/system-prompt.js";
import { TypedEventEmitter } from "./typed-emitter.js";
import type { RuntimeEvents, SessionPreparationResult } from "./types.js";

/**
 * 单个 agent 会话的 runtime 实例。
 *
 * 通过 createRuntime() 工厂创建，不要直接 new。
 */
export class AgentRuntime {
  /** 类型安全的事件发射器，UI 层通过 events.on() 订阅 */
  readonly events = new TypedEventEmitter<RuntimeEvents>();

  /** bootstrap 构建的核心依赖（不对外暴露，UI 层不应访问） */
  private readonly deps: AppDependencies;
  /** 会话持久化和状态持有者 */
  private readonly runningSession: RunningSession;
  /**
   * 对话历史（不含第一条静态 system prompt）。
   * 每次 sendUserMessage 后更新。
   * system prompt 在调用 runAgent 时拼接：[staticSystemMessage, ...history]
   */
  private history: LlmMessage[];
  /**
   * 当前静态 system prompt。大部分会话期间不变；v0.13 只有技能加载/卸载时重建。
   * 单独持有而非改写 deps，避免组合根构建的依赖对象变成隐式可变状态。
   */
  private staticSystemMessage: LlmMessage;
  /** 是否已命名会话（第一条用户消息时自动命名） */
  private hasAutoNamed = false;
  /** runtime 是否已关闭 */
  private closed = false;

  constructor(deps: AppDependencies, sessionResult: SessionPreparationResult) {
    this.deps = deps;
    this.runningSession = sessionResult.runningSession;
    this.history = [...(sessionResult.initialMessages ?? [])];
    this.staticSystemMessage = deps.staticSystemMessage;
    this.hasAutoNamed = this.history.length > 0;
  }

  // ─── 状态查询方法 ─────────────────────────────────────────

  /** 会话 ID（用于 session list/resume 等） */
  getSessionId(): string {
    return this.runningSession.sessionId;
  }

  /**
   * 获取对话历史（不含静态 system prompt）。
   * 返回副本，外部修改不影响内部状态。
   */
  getMessages(): LlmMessage[] {
    return [...this.history];
  }

  /** 获取当前 todo 列表（副本） */
  getTodos(): TodoItem[] {
    return this.runningSession.getTodos();
  }

  /** 获取当前轮数 */
  getTurnCount(): number {
    return this.runningSession.currentTurnCount;
  }

  /** 获取累计 token 用量（副本） */
  getUsage(): LlmUsage {
    return this.runningSession.currentUsage;
  }

  /** 获取已加载的项目指令（bootstrap 加载的，整个会话不变） */
  getProjectInstructions(): LoadedProjectInstructions | null {
    return this.deps.projectInstructions;
  }

  /** 获取启动时加载的经验记忆（会话期间不热重载）。 */
  getMemory(): LoadedMemory | null {
    return this.deps.memory;
  }

  /** 获取当前工作区根目录，供 UI 做本地提示和路径展示。 */
  getWorkspaceRoot(): string {
    return this.deps.workspace.root;
  }

  /**
   * 获取静态 system prompt（bootstrap 预构建的）。
   * 主要供调试/检查使用，UI 层通常不需要。
   */
  getStaticSystemMessage(): LlmMessage {
    return this.staticSystemMessage;
  }

  /** 获取可用于 UI 展示的技能列表快照。 */
  getSkills(): SkillListEntry[] {
    return this.deps.skillRegistry.list();
  }

  /** 当前活跃技能名；技能状态不随 session resume 持久化。 */
  getActiveSkillName(): string | null {
    return this.deps.skillRegistry.getActive()?.name ?? null;
  }

  /**
   * 用户显式通过交互入口加载技能。
   * `userInvocable=false` 只允许模型经 skill tool + 权限确认激活。
   */
  async loadSkill(name: string): Promise<void> {
    const skill = this.deps.skillRegistry.find(name);
    if (!skill) throw new Error(`Skill not found: ${name}`);
    if (!skill.userInvocable) {
      throw new Error(`Skill is not user-invocable: ${name}`);
    }

    const active = await this.deps.skillRegistry.load(name);
    this.rebuildStaticSystemMessage();
    this.events.emit("skillLoaded", active.name);
  }

  /** 用户显式卸载当前技能；无活跃技能时也保持幂等。 */
  unloadSkill(): void {
    this.deps.skillRegistry.unload();
    this.rebuildStaticSystemMessage();
    this.events.emit("skillUnloaded");
  }

  // ─── 操作方法 ─────────────────────────────────────────────

  /**
   * 发送一条用户消息并等待 agent 处理完成。
   *
   * 处理过程中会触发 textDelta/toolCall/toolResult/usage/todoUpdated/
   * contextTrimmed/permissionRequested 等事件。
   * 完成后触发 turnComplete 事件。
   *
   * @param text - 用户输入文本
   */
  async sendUserMessage(text: string): Promise<void> {
    if (this.closed) {
      throw new Error("Runtime is closed. Create a new runtime to continue.");
    }

    // 1. 构造用户消息，追加到历史
    const userMessage: LlmMessage = {
      id: generateMessageId(),
      role: "user",
      content: [{ type: "text", text }],
    };
    this.history.push(userMessage);
    await this.runningSession.recordMessage(userMessage);

    // 2. 第一条用户消息自动命名会话
    if (!this.hasAutoNamed) {
      const autoName = text.slice(0, 20).trim();
      if (autoName) {
        await writeSessionMetadata(this.runningSession.sessionId, { name: autoName });
      }
      this.hasAutoNamed = true;
    }

    // 3. 构造权限应答桥：ToolExecutionContext.requestPermission 实现为事件触发
    const toolExecutionContext: ToolExecutionContext = {
      businessContext: this.deps.toolBusinessContext,
      requestPermission: async (request) => {
        // 等待 UI 层通过事件应答
        return new Promise<{ status: "approved" | "rejected" }>((resolve) => {
          this.events.emit("permissionRequested", request, {
            approve: () => resolve({ status: "approved" }),
            deny: () => resolve({ status: "rejected" }),
          });
        });
      },
    };

    // 4. 调用 runAgent，callbacks 直接转发为 runtime 事件
    const result = await runAgent({
      provider: this.deps.provider,
      model: this.deps.env.model,
      messages: [this.staticSystemMessage, ...this.history],
      getStaticSystemPrompt: () => this.staticSystemMessage,
      tools: this.deps.tools,
      toolExecutor: this.deps.toolExecutor,
      toolExecutionContext,
      runningSession: this.runningSession,
      callbacks: {
        onTextDelta: (text) => this.events.emit("textDelta", text),
        onToolCall: (toolCall) => this.events.emit("toolCall", toolCall),
        onToolResult: (toolResult) => {
          this.events.emit("toolResult", toolResult);
          const entry = readMemoryWrittenEntry(toolResult.metadata);
          if (entry) {
            this.events.emit("memoryWritten", entry);
          }

          const skillChange = readSkillChange(toolResult.metadata);
          if (skillChange) {
            // skill tool 的 commit 已先原子更新 registry；Runtime 随即重建 prompt。
            // runAgent 在下一 model round 通过 getter 取得这里生成的新消息。
            this.rebuildStaticSystemMessage();
            if (skillChange.kind === "loaded") {
              this.events.emit("skillLoaded", skillChange.name);
            } else {
              this.events.emit("skillUnloaded");
            }
          }
        },
        onUsage: (usage) => this.events.emit("usage", usage),
        onContextPrepared: (ctxResult) => {
          if (ctxResult.wasTrimmed) {
            this.events.emit("contextTrimmed", ctxResult);
          }
        },
        onTodoUpdated: (items) => this.events.emit("todoUpdated", items),
      },
    });

    // 5. 更新历史（去掉第一条 system prompt，只保留对话历史）
    this.history = result.messages.slice(1);

    // 6. 记录轮次
    await this.runningSession.recordTurn();

    // 7. 处理 stop reason，触发对应事件
    if (result.stopReason === "error" && result.providerError) {
      this.events.emit("error", result.providerError);
    }

    // 8. 通知 turn 完成
    this.events.emit("turnComplete", {
      stopReason: result.stopReason,
      turnCount: result.turnCount,
      providerError: result.providerError,
    });
  }

  /** 仅替换 Skills 相关段，复用 bootstrap 已确定的其他静态来源。 */
  private rebuildStaticSystemMessage(): void {
    this.staticSystemMessage = buildStaticSystemPrompt({
      tools: this.deps.tools,
      workspaceRoot: this.deps.workspace.root,
      projectInstructions: this.deps.projectInstructions,
      memory: this.deps.memory,
      skills: this.deps.skillRegistry.list(),
      activeSkill: this.deps.skillRegistry.getActive(),
    });
  }

  /**
   * 清空对话历史（仅内存，不删除 session log 文件）。
   * 对应 /clear 命令。
   */
  clearHistory(): void {
    this.history = [];
  }

  /**
   * 关闭 runtime，释放 session log 等资源。
   * 关闭后不能再调用 sendUserMessage。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.events.removeAllListeners();
    await this.runningSession.sessionLog.close();
  }
}

/** 识别 skill tool 的结构化结果；其他工具 metadata 不受影响。 */
function readSkillChange(
  metadata: Record<string, unknown> | undefined,
): { kind: "loaded"; name: string } | { kind: "unloaded" } | null {
  if (!metadata) return null;
  if (metadata.kind === "skill_unloaded") return { kind: "unloaded" };
  if (metadata.kind === "skill_loaded" && typeof metadata.name === "string") {
    return { kind: "loaded", name: metadata.name };
  }
  return null;
}

/**
 * 从通用 tool-result metadata 中安全提取 write_memory 的结果。
 *
 * 工具层只写结构化 metadata，不依赖 Runtime；Runtime 在边界上识别 kind，
 * 再转成 memoryWritten 事件，避免 tools → runtime 的反向依赖。
 */
function readMemoryWrittenEntry(
  metadata: Record<string, unknown> | undefined,
): MemoryEntry | null {
  if (!metadata || metadata.kind !== "memory_written") return null;
  const raw = metadata.entry;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  if (
    typeof entry.path !== "string" ||
    typeof entry.type !== "string" ||
    typeof entry.slug !== "string" ||
    typeof entry.createdAt !== "string" ||
    typeof entry.updatedAt !== "string" ||
    typeof entry.content !== "string" ||
    typeof entry.why !== "string" ||
    typeof entry.truncated !== "boolean"
  ) {
    return null;
  }

  if (
    entry.type !== "user" &&
    entry.type !== "feedback" &&
    entry.type !== "project" &&
    entry.type !== "reference"
  ) {
    return null;
  }

  return entry as MemoryEntry;
}
