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
import { runAgent, type RunAgentHooks } from "../agent/run-agent.js";
import type { AppDependencies } from "./bootstrap.js";
import type { RunningSession } from "../session/running-session.js";
import { writeSessionMetadata } from "../persistence/session-metadata.js";
import type { ToolExecutionContext } from "../tools/types.js";
import type { TodoItem } from "../working-memory/todo/types.js";
import type { LoadedProjectInstructions } from "../memory/instructions/types.js";
import type { LoadedMemory, MemoryEntry } from "../memory/episodic/types.js";
import type { ActiveSkill, SkillListEntry } from "../memory/skills/types.js";
import type {
  HookBatchResult,
  HookEvent,
  HookExecutionMode,
} from "../hooks/types.js";
import { buildStaticSystemPrompt } from "../prompt/system-prompt.js";
import { getShellProvider } from "../shell/shell-provider-factory.js";
import type { ProjectOverview } from "../project-index/overview/types.js";
import { TypedEventEmitter } from "./typed-emitter.js";
import type { RuntimeEvents, RuntimeModelInfo, SessionPreparationResult, McpElicitationRequest } from "./types.js";
import { normalizeElicitationAnswer } from "../mcp/elicitation.js";
// 持久化信任/本机禁用由 facade 完成；用别名避免与本类同名方法冲突。
import { trustMcpServer as persistMcpTrust, setMcpServerEnabled as persistMcpEnabled } from "./mcp.js";
import type { PermissionMode } from "../permissions/types.js";
import { resolveModelRef } from "../config/model-ref.js";
import type { ResolvedModel } from "../config/types.js";
import { TurnController, type TurnStatus, type TurnOutcome } from "./turn-controller.js";
import { RuntimeBusyError } from "./errors.js";

/**
 * 单个 agent 会话的 runtime 实例。
 *
 * 通过 createRuntime() 工厂创建，不要直接 new。
 */
export class AgentRuntime {
  /** 类型安全的事件发射器，UI 层通过 events.on() 订阅 */
  readonly events = new TypedEventEmitter<RuntimeEvents>();

  /**
   * v0.21：当前生效的只读配置（catalog→全局→项目→env 合并后）。
   *
   * 启动时冻结，整段会话不变（不做热重载）。Chat 视图显示当前模型、feature 开关、
   * shell 类型时直接读本字段，无需自己再加载一遍。写配置走 runtime/config facade，
   * 落盘后提示用户重启。
   */
  readonly config: AppDependencies["config"];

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
  /** 项目命令 Hook 的本 Runtime 信任状态；不会随 session resume 持久化。 */
  private hookTrust: "unasked" | "trusted" | "denied" = "unasked";
  /** 并发生命周期边界共享同一次询问，避免首批匹配 Hook 重复弹出信任提示。 */
  private hookTrustRequest: Promise<boolean> | undefined;
  /** runtime 是否已关闭 */
  private closed = false;
  /** v1.1：detach LSP service 状态监听的句柄（close 时调用）。 */
  private detachLspListeners: (() => void) | null = null;
  /**
   * v1.1.1/v1.2：turn 运行中发生"静态 system prompt 输入变化"时，把重建延迟到 turn 回到
   * idle。触发源：LSP 总开关跳变（service 侧已 live 地 register/unregister `lsp` 工具，
   * runtime 只需让 priority=55 教育段跟上）、项目导航开关跳变（onToolsChanged）、项目全貌
   * 指纹变化。在 API round 中途换静态 prompt 会破坏请求一致性，故一律延后到 idle/error。
   */
  private pendingStaticRebuild = false;
  /**
   * v1.2：当前项目全貌（priority=60 静态段输入）。
   *
   * 初值来自 bootstrap 的 deps.projectOverview；每条 user turn 间隙用指纹检查刷新本副本
   * （不修改 deps——组合根快照保持不可变，与 staticSystemMessage 同一种处理范式）。
   */
  private projectOverview: ProjectOverview | null = null;

  /**
   * v1.2.1：编辑器活动上下文（VSCode 入口专属）。
   *
   * 静态 set：不 emit 事件（用户每次切文件时 push 到 typed-emitter 会污染事件总线）。
   * 走 `setWorkspaceActivity(activity)` 私有 setter 接收，assembler 在每轮
   * `runAgent` 调用前读 `getWorkspaceActivity()`。CLI/TUI 入口不构造这个对象，
   * 字段保持 null，injector 自然跳过。
   */
  private workspaceActivity: import("./types.js").WorkspaceActivity | null = null;

  // ─── v0.19 Turn 生命周期状态机 ─────────────────────────────
  /**
   * 当前 turn 生命周期状态。runtime 是 status 的唯一真相源：
   * 所有 status 变迁只在 transition() 中发生并经 statusChanged 广播，
   * UI 层只订阅、不推导（偿还 v0.18 遗留的"host 与 shared adapter 各自推导 status"技术债）。
   *
   * 与 PermissionMode 正交：权限模式仍由 PermissionGate 独立持有，禁止合并进本 FSM。
   */
  private turnStatus: TurnStatus = "idle";
  /**
   * 当前进行中的 turn 句柄。turn 结束（含清理）后在 finally 置空，
   * 保证 error/abort 后用户能立即发下一条消息（不变量 6）。
   */
  private current: TurnController | null = null;
  /**
   * v0.21：当前会话实际使用的模型。
   *
   * 初值来自 bootstrap 解析的 config.model（deps.mainModel）；resume 时若 session log
   * 最后一次 model_switched 仍可解析，则用它覆盖。运行期可由 setModel() 切换（下一轮
   * turn 生效），是会话级状态——不回写 config，除非用户显式"设为默认"。
   *
   * 为什么不每轮重新读 deps.mainModel：deps 是组合根构建的一次性快照，刻意不可变；
   * 会话级可变选择收敛在本字段，和 PermissionGate 的模式状态是同一种处理范式。
   */
  private currentModel: ResolvedModel;

  /** v1.0 MCP：elicitation 请求的合成序号，供 UI 关联请求与应答。 */
  private nextElicitationId = 1;

  /** 常驻 MCP 服务（内核 registry）；无 MCP 配置时为 null。 */
  private get mcpRegistry() {
    return this.deps.mcp?.service ?? null;
  }

  constructor(deps: AppDependencies, sessionResult: SessionPreparationResult) {
    this.deps = deps;
    this.config = deps.config;
    this.runningSession = sessionResult.runningSession;
    this.history = [...(sessionResult.initialMessages ?? [])];
    this.staticSystemMessage = deps.staticSystemMessage;
    this.hasAutoNamed = this.history.length > 0;
    // resume 时恢复上次的模型选择；无记录或已失效则沿用 config.model。
    this.currentModel = sessionResult.restoredModel ?? deps.mainModel;
    // v1.2：全貌初始值来自 bootstrap（启动时算过一次 compact 版本）。
    this.projectOverview = deps.projectOverview ?? null;

    // v0.16.1：resume 时把 PermissionGate 恢复到上次记录的模式。
    // 这里不发射 modeChanged（此时 UI 尚未订阅）；入口层在初始化时通过
    // getPermissionMode() 读取当前模式来 seed UI 状态。
    if (sessionResult.restoredMode) {
      this.deps.toolExecutor.permissionGate.setMode(sessionResult.restoredMode);
    }

    // v1.0 MCP：把 registry 的状态变化桥成 runtime typed 事件 + session JSONL 审计。
    // registry 不 import runtime（反向依赖倒置），这里是唯一的接缝：kernel 上报，runtime 广播。
    // 常驻服务可能已有全局监听者（VSCode 面板）；附件监听者是额外的会话期桥接。
    if (this.deps.mcp) {
      this.deps.mcp.attachment.setListeners({
        onServerStatus: (handle) => {
          this.events.emit("mcpServerStatus", handle);
          // server 被禁用/拒绝时，同步清掉会话级 loadedMcpTools 里该前缀的条目
          // （模型用 tool_search 加载过的延迟工具名）。虽然 buildInjection 每轮会用
          // 当前已连接 server 过滤兜底，但主动清能让集合/metadata 保持干净，不残留。
          if (handle.status === "disabled" || handle.status === "denied") {
            this.runningSession.unloadMcpToolsByPrefix(`mcp__${handle.normalizedName}`);
          }
          // connected/failed/untrusted/denied 等终态写一条审计；connecting 是瞬时态不写。
          if (handle.status !== "pending" && handle.status !== "connecting") {
            void this.runningSession.recordMcpConnect({
              serverId: handle.id,
              status: handle.status,
              transport: handle.config.transport,
              error: handle.error,
            });
          }
        },
        onToolsDiscovered: (serverId, tools) => {
          this.events.emit("mcpToolsDiscovered", serverId, tools);
        },
        onToolProgress: (serverId, toolName, data) => {
          this.events.emit("mcpToolProgress", serverId, toolName, data);
        },
        onError: (serverId, error) => {
          const message = error instanceof Error ? error.message : String(error);
          this.events.emit("mcpError", serverId, message);
          void this.runningSession.recordMcpError(serverId, message);
        },
        onAuthRequired: (serverId, detail) => {
          this.events.emit("mcpAuthRequired", { serverId, reason: detail.reason, authUrl: detail.authUrl, oauth: detail.oauth });
        },
        onElicitation: (serverId, normalized, respond) => {
          // normalized 已由内核把 requestedSchema 归一成 fields 列表（含类型降级 + 清洗）。
          // requestId 用合成序号供 UI 关联；真正的 JSON-RPC 配对由 client 内部负责。
          // UI 回传的 response 形状与 ElicitationAnswer 一致，这里透传给 registry 做类型 coerce。
          const req: McpElicitationRequest = {
            requestId: this.nextElicitationId++,
            serverId,
            title: normalized.title,
            ...(normalized.message ? { message: normalized.message } : {}),
            fields: normalized.fields,
          };
          this.events.emit("mcpElicitationRequested", req, (response: unknown) => {
            const answer = normalizeElicitationAnswer(response);
            // 记录用户对该表单的处置（accept/decline/cancel），供 replay 审计。
            void this.runningSession.recordMcpElicitation(serverId, answer.action);
            respond(answer);
          });
        },
      });
    }

    // v1.1 LSP：把 service 的 server 状态变化桥成 runtime typed 事件。
    // service 不 import runtime（反向依赖倒置），这里是唯一接缝：kernel 上报，runtime 广播。
    // 宿主共享服务可能已有全局监听者（VSCode 面板）；这里的监听是会话期附加桥接，close 时 detach。
    if (this.deps.lsp) {
      this.detachLspListeners = this.deps.lsp.service.setListeners({
        onStatus: (view) => this.events.emit("lspServerStatus", view),
      });
      // v1.1.1：LSP 总开关跳变时，service 已 live 地 register/unregister 了 `lsp` 工具；
      // 这里只需让静态 system prompt（priority=55 LSP 教育段按工具是否存在开关）跟上。
      // turn 运行中延迟到 idle 再重建，避免 API round 中途改静态前缀。
      this.deps.lsp.attachment.setListeners({
        onEnabledChanged: () => {
          if (this.turnStatus === "idle" || this.turnStatus === "error") {
            this.rebuildStaticSystemMessage();
          } else {
            this.pendingStaticRebuild = true;
          }
        },
      });
    }

    // v1.2：项目导航开关跳变（find_file / project_overview / lsp_diagnostics 注册或注销、
    // 全貌段需要重建）时让静态 system prompt 跟上。工具注册/注销由 ProjectNavigationService
    // 的 attach 机制 live 完成（工具列表每轮重新导出天然热切换），这里只需重建静态段
    // （priority=60 全貌段按 projectOverview 是否存在开关）。同样延迟到 idle。
    if (this.deps.projectNavigation) {
      this.deps.projectNavigation.attachment.setListeners({
        onToolsChanged: () => {
          if (this.turnStatus === "idle" || this.turnStatus === "error") {
            this.rebuildStaticSystemMessage();
          } else {
            this.pendingStaticRebuild = true;
          }
        },
      });
    }
  }

  // ─── 状态查询方法 ─────────────────────────────────────────

  /**
   * v0.19：获取当前 turn 生命周期状态。
   *
   * 供入口层在初始化时 seed UI（runtime 启动时为 idle，但尚未发过 statusChanged）。
   * 运行中状态变化一律通过 statusChanged 事件广播，UI 不应轮询此方法。
   */
  getStatus(): TurnStatus {
    return this.turnStatus;
  }

  // ─── v0.19 Turn 状态机 ─────────────────────────────────────

  /**
   * 集中式状态转换。断言当前状态允许该转换，否则抛编程错误，尽早发现 bug
   * （例如 aborting 状态下又收到 turnComplete、或重复触发同一状态）。
   *
   * 合法转换表见 design v0.19 §4.2。每次成功转换都经 statusChanged 广播一次，
   * 是 status 的唯一出口。
   */
  private transition(next: TurnStatus): void {
    if (next === this.turnStatus) {
      throw new Error(`Turn transition: already in "${next}" (duplicate transition)`);
    }
    if (!ALLOWED_TRANSITIONS[this.turnStatus].includes(next)) {
      throw new Error(
        `Illegal turn transition: "${this.turnStatus}" -> "${next}"`,
      );
    }
    this.turnStatus = next;
    this.events.emit("statusChanged", next);
    // turn 收敛到 idle/error 后，补做运行中被延迟的静态 prompt 重建（LSP 开关跳变 /
    // 项目导航开关跳变 / 全貌指纹变化）。放在广播之后：UI 先收到 idle，再感知 prompt
    // 已更新（不影响当前已结束的 turn）。
    if ((next === "idle" || next === "error") && this.pendingStaticRebuild) {
      this.pendingStaticRebuild = false;
      this.rebuildStaticSystemMessage();
    }
  }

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

  // ─── v0.16.1：权限模式切换（Plan Mode） ──────────────────

  /**
   * 获取当前权限模式。
   *
   * 供入口层在初始化时 seed UI（例如 resume 后仍处于 plan 模式时显示指示器）。
   */
  getPermissionMode(): PermissionMode {
    return this.deps.toolExecutor.permissionGate.getMode();
  }

  /**
   * 切换权限模式（/plan、/normal 等用户命令调用）。
   *
   * 与工具触发的模式切换共用同一出口：写 session log + 发射 modeChanged 事件，
   * 保证 UI 状态栏和持久化状态始终一致。模式切换是同步的内存操作，session log
   * 写入异步进行（失败不阻塞切换，与工具记录语义一致）。
   */
  setPermissionMode(mode: PermissionMode, reason = "user_command"): void {
    const previous = this.deps.toolExecutor.permissionGate.getMode();
    if (previous === mode) return;

    this.deps.toolExecutor.permissionGate.setMode(mode);
    void this.runningSession.recordModeChange(previous, mode, reason);
    this.events.emit("modeChanged", mode, previous, reason);
  }

  /**
   * 处理工具返回的模式变更 metadata（enter_plan_mode / exit_plan_mode）。
   *
   * 工具已经调用 gate.setMode/restorePrePlanMode 完成了实际切换；这里只负责
   * 在 Runtime 边界补记 session log 并发射事件，使工具层不感知 Runtime/UI，
   * 与 skill 工具的 metadata 回传模式一致。
   */
  private applyToolModeChange(change: {
    from: PermissionMode;
    to: PermissionMode;
    reason: string;
  }): void {
    void this.runningSession.recordModeChange(change.from, change.to, change.reason);
    this.events.emit("modeChanged", change.to, change.from, change.reason);
  }

  // ─── v0.21：会话级模型切换 ────────────────────────────────

  /**
   * 获取当前会话正在使用的模型快照。
   *
   * 供入口层 seed UI（chat 头部模型选择器的初始选中态）。切换一律通过
   * modelChanged 事件广播，UI 不应轮询此方法。
   */
  getCurrentModel(): RuntimeModelInfo {
    return toModelInfo(this.currentModel);
  }

  /**
   * 切换当前会话使用的模型（下一轮 turn 生效）。
   *
   * 设计同权限模式：这是会话级、运行时可变的选择，默认**不写** warpcode.jsonc。
   * 用户点"设为默认"时，入口层应先经 config facade 把 model 字段持久化到项目 jsonc，
   * 再调用本方法（reason="persisted"），让切换与持久化解耦、可分别测试。
   *
   * 校验：ref 必须是 "provider/model" 形式、provider 已定义、且该 provider 有凭证；
   * 否则抛 WarpcodeError（消息里带 set-key 提示），UI 捕获后引导用户去设置凭证。
   * 模型名本身不做白名单——允许自定义输入（provider/model 可含任意 modelId）。
   *
   * @param ref    "provider/model" 引用
   * @param reason 来源标记（user_command / resumed / persisted）
   */
  setModel(ref: string, reason = "user_command"): void {
    const resolved = resolveModelRef(
      ref,
      this.deps.config,
      this.deps.config.registry,
      "model",
    );
    const previous = toModelInfo(this.currentModel);
    const next = toModelInfo(resolved);
    // 按"真正发给上游的身份"判等，而不是 ref 字符串——同模型可能既有别名 ref 又有裸写
    // 上游 id 的 ref（别名/id 仅大小写不同尤其常见），两者指向同一上游模型，不应触发一次
    // 假切换 + 假审计记录。
    if (
      previous.providerId === next.providerId &&
      previous.upstreamModelId === next.upstreamModelId
    ) {
      return;
    }

    this.currentModel = resolved;
    // 持久化审计异步进行，失败不阻塞切换（与 recordModeChange 一致）。
    void this.runningSession.recordModelSwitch({
      ref: next.ref,
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      reason,
    });
    this.events.emit("modelChanged", next, previous, reason);
  }

  // ─── 操作方法 ─────────────────────────────────────────────

  /**
   * 发送一条用户消息并等待 agent 处理完成。
   *
   * v0.19：turn 生命周期入口。先做单 turn 互斥（current 已存在则抛 RuntimeBusyError），
   * 创建 TurnController 并经 transition("running") 进入 running，再委托 runTurn 执行。
   * 无论 completed / error /（Stage 2 起）aborted，finally 都清空 current 并 settle，
   * 保证用户能立即发下一条消息（不变量 1、6）。
   *
   * 处理过程中会触发 textDelta/toolCall/toolResult/usage/todoUpdated/
   * contextTrimmed/permissionRequested/turnStarted/statusChanged 等事件。
   * 结束时触发 turnComplete 事件。
   *
   * @param text - 用户输入文本
   */
  async sendUserMessage(text: string): Promise<void> {
    if (this.closed) {
      throw new Error("Runtime is closed. Create a new runtime to continue.");
    }
    // 单 turn 互斥：current 存在即有 turn 在跑。直接调用方应走 cancelTurn->sendUserMessage
    // 两步中断重发（UI 正常路径），而非并发调用。
    if (this.current) {
      throw new RuntimeBusyError();
    }

    // 创建 turn 句柄并进入 running（在任何 await 之前完成，确保并发调用立刻被拒）。
    const turn = new TurnController(generateTurnId());
    this.current = turn;
    this.transition("running");
    await this.runningSession.recordTurnStarted(turn.id);
    this.events.emit("turnStarted", { turnId: turn.id });

    let outcome: TurnOutcome = "completed";
    try {
      outcome = await this.runTurn(text, turn);
      // v0.19：aborted 结局由 runTurn 已发 turnAborted，这里补 aborting -> idle 终态转换。
      if (outcome === "aborted") {
        this.transition("idle");
      }
    } catch (err) {
      // runTurn 内部已处理 provider 错误（stopReason=error，不抛）与 aborted（不抛）；
      // 这里只兜底真正未预期的异常。runtime 必须回到可恢复状态（不变量 6），因此不 rethrow。
      const message = err instanceof Error ? err.message : String(err);
      if (turn.isAborted) {
        // 异常发生在中断过程中：按 aborted 收敛，不当作 error。
        await this.runningSession.recordTurnAborted(
          turn.id,
          turn.reason ?? "user_cancelled",
        );
        this.events.emit("turnAborted", {
          turnId: turn.id,
          reason: turn.reason ?? "user_cancelled",
          usage: this.runningSession.currentUsage,
        });
        outcome = "aborted";
        if (this.turnStatus === "aborting") this.transition("idle");
      } else {
        this.events.emit("error", message);
        outcome = "error";
        if (this.turnStatus === "running" || this.turnStatus === "waiting_permission") {
          this.transition("error");
        }
        // 仍发 turnComplete，让 UI 标记 streaming 结束、turn 边界结束。
        this.events.emit("turnComplete", {
          stopReason: "error",
          turnCount: this.runningSession.currentTurnCount,
          providerError: message,
        });
      }
    } finally {
      turn.complete(outcome);
      this.current = null;
    }
  }

  /**
   * v0.19：中断当前正在进行的 turn（Stop 按钮或中断重发）。
   *
   * 幂等：aborting 状态下重复调用直接返回已有 settled，不重复 kill（边界场景 #2）。
   * transition(running|waiting_permission -> aborting) 后 abort 信号，信号传播到模型流 /
   * 工具 / ShellProvider / 权限等待（Case C）；runAgent 检测到后修复 transcript 并返回 aborted，
   * runTurn 发 turnAborted，sendUserMessage 补 aborting -> idle。
   *
   * 先 transition 再 abort：requestPermission 桥的 abort 监听不再尝试转回 running，
   * cancelTurn 与 approve 的竞态由状态机裁定（边界场景 #1：abort 优先，approve 忽略）。
   *
   * @returns turn 结局；无运行中的 turn 时返回 undefined。
   */
  async cancelTurn(reason = "user_cancelled"): Promise<TurnOutcome | undefined> {
    if (this.closed) {
      throw new Error("Runtime is closed. Create a new runtime to continue.");
    }
    if (!this.current) return undefined;
    if (this.turnStatus === "aborting") return this.current.settled;
    this.transition("aborting");
    this.current.abort(reason);
    return this.current.settled;
  }

  /**
   * v0.19：单次 turn 的实际执行体（由 sendUserMessage 在 running 状态下调用）。
   *
   * 负责构造用户消息、auto-name、hooks、toolExecutionContext、调用 runAgent，
   * 并把 turn.signal 穿透给 runAgent / provider / 工具。runAgent 在 abort 时已修复
   * transcript（design §7）；这里只在退出后按结局发事件，终态转换由 sendUserMessage 统一做。
   *
   * @param turn 当前 turn 句柄（含 AbortSignal）
   * @returns turn 结局（completed / error / aborted）
   */
  private async runTurn(text: string, turn: TurnController): Promise<TurnOutcome> {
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
        // 必须显式传 cwd：writeSessionMetadata 默认用 process.cwd()，
        // 在 VSCode 扩展宿主里 process.cwd() 是 "/"，会导致 ENOENT。
        await writeSessionMetadata(
          this.runningSession.sessionId,
          { name: autoName },
          { cwd: this.deps.workspace.root },
        );
        // 通知 UI（chat 顶部标题）刷新会话名；历史列表下次读盘也会拿到一致的名字。
        this.events.emit("sessionRenamed", autoName);
      }
      this.hasAutoNamed = true;
    }

    const commonHookContext = () => ({
      sessionId: this.runningSession.sessionId,
      cwd: this.deps.workspace.root,
      timestamp: new Date().toISOString(),
    });

    const runAgentHooks: RunAgentHooks = {
      beforeModelRound: async (input) => {
        const batch = await this.executeHooks(
          "beforeModelRound",
          { ...commonHookContext(), ...input },
          "rejecting",
        );
        return { rejected: batch.rejected, reason: batch.reason };
      },
      afterModelRound: async (input) => {
        await this.executeHooks(
          "afterModelRound",
          { ...commonHookContext(), ...input },
          "observing",
        );
      },
      afterToolCall: async ({ toolCall, result }) => {
        // v1.2：frecency 回写（find_file 曝光 / 文件访问）。这是工具执行后的统一观察点，
        // 工具本身保持纯查询语义。find_file 的结果路径在 metadata.paths（工具层已填），
        // read/edit/write 的路径在 input.path（workspace 相对，service 内部会归一化）。
        //
        // v1.2.1 PR 3：扩展到 grep（每命中 0.15，封顶 1.0）；read/edit/write 权重从默认 0.6
        // 调为 1.0——spec 表格里这些都是"强信号"，1.0 weight 仍远在 MAX_ACCESSES=20 容量内。
        const navService = this.deps.projectNavigation?.service;
        if (navService && !result.isError) {
          if (toolCall.name === "find_file") {
            const paths = (result.metadata as Record<string, unknown> | undefined)?.["paths"];
            if (Array.isArray(paths)) {
              navService.recordSearch(paths.filter((p): p is string => typeof p === "string"));
            }
          } else if (
            (toolCall.name === "read_file" || toolCall.name === "edit_file" || toolCall.name === "write_file")
            && typeof (toolCall.input as Record<string, unknown> | undefined)?.["path"] === "string"
          ) {
            navService.recordAccess(
              (toolCall.input as Record<string, unknown>)["path"] as string,
              1.0,  // v1.2.1：强信号
            );
          } else if (toolCall.name === "grep") {
            // grep 结果：content 是 `<path>:<line>:<text>\n...` 形式（见 src/tools/grep.ts）。
            // 解析出命中按路径聚合，每命中 0.15，封顶 1.0（避免 12+ 命中同文件让单文件霸榜）。
            const content = result.content;
            if (typeof content === "string") {
              const counts = aggregateGrepHits(content);
              for (const [path, count] of counts) {
                navService.recordAccess(path, Math.min(1.0, count * 0.15));
              }
            }
          }
        }

        await this.executeHooks(
          "afterToolCall",
          {
            ...commonHookContext(),
            tool: {
              id: toolCall.id,
              name: toolCall.name,
              isError: result.isError === true,
            },
          },
          "observing",
          toolCall.name,
        );

        if (isFileWriteTool(toolCall.name) && !result.isError) {
          const file = readFileWriteMetadata(result.metadata);
          if (file?.approvalStatus === "approved") {
            const batch = await this.executeHooks(
              "afterFileWrite",
              { ...commonHookContext(), file },
              "observing",
              toolCall.name,
            );
            if (batch.executedCount > 0) {
              // 格式化器可能再次改写文件；强制模型重新 read_file 建立真实快照。
              this.deps.toolBusinessContext.readTracker.forget(file.path);
            }
          }
        }

        if (toolCall.name === "bash") {
          const command = readBashMetadata(result.metadata);
          if (command) {
            await this.executeHooks(
              "afterCommand",
              { ...commonHookContext(), command },
              "observing",
              toolCall.name,
            );
          }
        }
      },
    };

    // 4. 构造权限应答桥：ToolExecutionContext.requestPermission 实现为事件触发
    const toolExecutionContext: ToolExecutionContext = {
      // v0.19：把 turn.signal 注入 businessContext，流到 tool.run/prepare/commit 与
      // ToolExecutor 的权限等待（Case C）。spread 而非改 deps，避免组合根依赖变可变。
      businessContext: { ...this.deps.toolBusinessContext, signal: turn.signal },
      hooks: {
        beforeToolCall: async ({ toolCall, isReadOnly }) => {
          const batch = await this.executeHooks(
            "beforeToolCall",
            {
              ...commonHookContext(),
              tool: {
                id: toolCall.id,
                name: toolCall.name,
                input: summarizeToolInput(toolCall.input),
                isReadOnly,
              },
            },
            "rejecting",
            toolCall.name,
          );
          return { rejected: batch.rejected, reason: batch.reason };
        },
      },
      requestPermission: async (request) => {
        // v0.19：进入权限审批时切到 waiting_permission 子状态（仍占用 turn slot）。
        // 仅从 running 进入；若已在 waiting_permission（嵌套审批，理论不发生）则不重复转换。
        if (this.turnStatus === "running") {
          this.transition("waiting_permission");
        }
        // 等待 UI 层通过事件应答
        return new Promise<{ status: "approved" | "rejected" }>((resolve) => {
          // v0.19 Case C：turn 被中断时，pending 审批立即结算为 rejected（cancelTurn
          // 已 transition 到 aborting，这里的 waiting_permission 守卫不再 transition）。
          // 这保证 requestPermission 不会无限挂起，且 tool_use 有对应 result。
          const onAbort = () => resolve({ status: "rejected" });
          if (turn.signal.aborted) {
            onAbort();
            return;
          }
          turn.signal.addEventListener("abort", onAbort, { once: true });
          this.events.emit("permissionRequested", request, {
            approve: () => {
              turn.signal.removeEventListener("abort", onAbort);
              if (this.turnStatus === "waiting_permission") this.transition("running");
              resolve({ status: "approved" });
            },
            deny: () => {
              turn.signal.removeEventListener("abort", onAbort);
              if (this.turnStatus === "waiting_permission") this.transition("running");
              resolve({ status: "rejected" });
            },
          });
        });
      },
    };

    // v1.2：workspace 诊断动态段来源。runAgent 每轮 assembleModelInput 前调用一次：
    // 注入器内部有 30s 节流（编辑经 invalidate 跳过节流）+ 500ms 竞速预算 + LRU 已投递
    // 去重，因此高频轮询成本极低；LSP 无可用 manager 或 flag 关闭时返回 undefined（不注入）。
    const workspaceDiagnosticsGetter = (() => {
      if (!this.deps.projectNavigation) return undefined;
      const injector = this.deps.projectNavigation.service.getDiagnosticsInjector();
      const manager = this.deps.lsp?.service.getManager() ?? null;
      if (!injector || !manager) return undefined;
      return () => injector
        .build(
          // manager 的收集是同步快照（遍历已连接 client 的诊断缓存），signal 用于注入器
          // 内部的 500ms 竞速超时；manager 方法本身不需要 signal。
          { collectWorkspaceDiagnostics: () => manager.collectWorkspaceDiagnostics() },
          Date.now(),
          turn.signal,
        )
        .catch(() => null);
    })();

    // 5. 调用 runAgent，callbacks 直接转发为 runtime 事件
    // v0.21：每轮 turn 开始时从 this.currentModel 取当前模型，而不是用启动时固定的
    // deps.mainModel——这样用户在 chat 头部切换模型后，下一条消息立即生效，无需重建 runtime。
    // contextWindow 由 run-agent 内部按 provider+model 重新查询，切换模型自动适配。
    // contextDebug 透传给 assembler，agent loop 不再直读 process.env。
    const activeModel = this.currentModel;
    const result = await runAgent(
      {
        provider: activeModel.provider,
        model: activeModel.upstreamModelId,
        // 透传已解析的 contextWindow，避免 run-agent 用上游 id 反查失败（别名 ≠ 上游 id 时）。
        contextWindow: activeModel.contextWindow,
        // 透传输出上限（model.limit.output），用于上下文裁剪预留与上游 max_tokens。
        maxOutputTokens: activeModel.maxOutputTokens,
        contextDebug: this.config.runtime.contextDebug,
        getStaticSystemPrompt: () => this.staticSystemMessage,
        getWorkspaceDiagnostics: workspaceDiagnosticsGetter,
        // v1.2.1：VSCode 入口通过 setWorkspaceActivity 注入的状态；CLI/TUI 入口不调 setter，
        // 字段保持 null，assembler 不注入该段。同 runAgent 字段名 getWorkspaceActivity
        // 与 setter 名 setWorkspaceActivity 区分——前者是每轮读取的 getter。
        getWorkspaceActivity: () => this.workspaceActivity,
        tools: this.deps.tools,
        toolExecutor: this.deps.toolExecutor,
        // v1.0 MCP：附件的 promptSource 是延迟注入源（自适应阈值读本 runtime 工具数 +
        // 延迟清单）；为 null 时不注入。不能直接传 registry——阈值要按本附件 ToolRegistry 算。
        mcpSource: this.deps.mcp?.attachment.promptSource,
      },
      {
        messages: [this.staticSystemMessage, ...this.history],
        toolExecutionContext,
        runningSession: this.runningSession,
        hooks: runAgentHooks,
        // v0.19：把 turn 的 AbortSignal 穿透给 runAgent（模型流 / 工具 / transcript 修复）。
        signal: turn.signal,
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

            // v0.16.1：enter/exit_plan_mode 工具在 run/commit 中已切换 gate 模式，
            // 这里在 Runtime 边界补记 session log 并发射 modeChanged 事件。
            const modeChange = readPlanModeChange(toolResult.metadata);
            if (modeChange) {
              this.applyToolModeChange(modeChange);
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
      },
    );

    // 6. 更新历史（去掉第一条 system prompt，只保留对话历史）
    this.history = result.messages.slice(1);

    // 7. 记录轮次
    await this.runningSession.recordTurn();

    // v0.19：cancel 已发起则一律算 aborted（即使 runAgent 正常返回，race 下也按中断处理）。
    // runAgent 在 abort 时已修复 transcript；正常返回则 transcript 本就合法，无需修复。
    if (turn.isAborted) {
      await this.runningSession.recordTurnAborted(
        turn.id,
        turn.reason ?? "user_cancelled",
      );
      this.events.emit("turnAborted", {
        turnId: turn.id,
        reason: turn.reason ?? "user_cancelled",
        usage: this.runningSession.currentUsage,
      });
      return "aborted";
    }

    // 8. provider/agent 错误先触发 onError Hook，再通知 UI；Hook 失败不会覆盖原始错误。
    let outcome: TurnOutcome = "completed";
    if (result.stopReason === "error" && result.providerError) {
      await this.executeHooks(
        "onError",
        { ...commonHookContext(), source: "agent", error: result.providerError },
        "observing",
      );
      this.events.emit("error", result.providerError);
      outcome = "error";
    }

    // 9. user turn 的同步 Hook 全部结束后，UI 才收到 turnComplete。
    await this.executeHooks(
      "afterUserTurn",
      {
        ...commonHookContext(),
        turnCount: result.turnCount,
        stopReason: result.stopReason,
        usage: this.runningSession.currentUsage,
      },
      "observing",
    );

    // 在 hooks 之后、turnComplete 之前切到终态：让 UI 同时收到 statusChanged(idle/error)
    // 与 turnComplete，避免"hook 还在跑却已显示 idle"。runAgent 返回时已回到 running
    //（waiting_permission 在审批 resolve 时已切回）。aborted 已提前 return，不走到这里。
    this.transition(outcome === "error" ? "error" : "idle");

    // turnComplete 在 normal 与 error 两种结局都发出：前者是"turn 正常结束"，
    // 后者让 UI 标记 streaming 结束、turn 边界结束（statusChanged 已携带 error 终态）。
    this.events.emit("turnComplete", {
      stopReason: result.stopReason,
      turnCount: result.turnCount,
      providerError: result.providerError,
    });

    // v1.2：user turn 间隙刷新项目全貌静态段（best-effort、不阻塞返回；500ms 预算内
    // 对比指纹，变化则重建静态 prompt，下一条消息即生效）。
    void this.maybeRefreshProjectOverview();

    return outcome;
  }

  /**
   * 某个生命周期边界确实匹配到项目命令时，才建立本 Runtime 的 Hook 信任。
   *
   * 返回 false 只表示跳过 project Hook；进程内 callback 仍由 executeHooks 正常执行。
   * dontAsk 模式无法弹出交互，按安全默认值直接拒绝。bypassPermissions 也不会自动信任
   * 仓库命令，因为 Hook 不在普通工具权限策略的授权范围内。
   */
  private async ensureHookTrust(event: HookEvent, matcher?: string): Promise<boolean> {
    const matchingHooks = this.deps.hookRegistry.listMatchingProjectHooks(event, matcher);
    if (matchingHooks.length === 0) return true;
    if (this.hookTrust === "trusted") return true;
    if (this.hookTrust === "denied") return false;

    if (this.deps.toolExecutor.permissionGate.getMode() === "dontAsk") {
      this.hookTrust = "denied";
      return false;
    }

    // 多个并发生命周期边界可能在首次确认完成前同时到达。所有调用共享同一个 Promise，
    // 保证当前 Runtime 只出现一次信任提示，最终状态也只由这次回答决定。
    if (!this.hookTrustRequest) {
      const summary = matchingHooks
        .map((hook) => {
          const match = hook.match ? ` (match: ${hook.match})` : "";
          return `- ${hook.event}${match}: ${hook.command}`;
        })
        .join("\n");

      this.hookTrustRequest = new Promise<boolean>((resolve) => {
        this.events.emit(
          "permissionRequested",
          {
            kind: "hook_trust",
            toolName: "hooks",
            message:
              "A matching project Hook is ready to run at this lifecycle boundary:\n" +
              `${summary}\n\nEnable project Hooks for this Runtime?`,
          },
          {
            approve: () => resolve(true),
            deny: () => resolve(false),
          },
        );
      });
    }

    const trusted = await this.hookTrustRequest;
    this.hookTrust = trusted ? "trusted" : "denied";
    this.hookTrustRequest = undefined;
    return trusted;
  }

  /** 执行 Hook 后先持久化审计日志，再向交互入口广播观察事件。 */
  private async executeHooks(
    event: HookEvent,
    context: Record<string, unknown>,
    mode: HookExecutionMode,
    matcher?: string,
  ): Promise<HookBatchResult> {
    const includeProjectHooks = await this.ensureHookTrust(event, matcher);
    const batch = await this.deps.hookExecutor.execute(event, context, {
      mode,
      includeProjectHooks,
      ...(matcher !== undefined ? { matcher } : {}),
      // v0.19：把当前 turn 的 AbortSignal 传给 hook 执行器，中断时 kill 命令 hook。
      signal: this.current?.signal,
    });

    for (const log of batch.logs) {
      await this.runningSession.recordHookExecution(log);
    }
    for (const result of batch.results) {
      this.events.emit("hookExecuted", result);
    }
    return batch;
  }

  /** 重建静态 system prompt（复用 bootstrap 已确定的其他静态来源）。 */
  private rebuildStaticSystemMessage(): void {
    this.staticSystemMessage = buildStaticSystemPrompt({
      tools: this.deps.tools,
      workspaceRoot: this.deps.workspace.root,
      projectInstructions: this.deps.projectInstructions,
      memory: this.deps.memory,
      skills: this.deps.skillRegistry.list(),
      activeSkill: this.deps.skillRegistry.getActive(),
      // 修复既有漏传：bootstrap 构建时传了 shellType，重建路径此前遗漏，导致切换 shell
      // 后重建出的静态段丢失 shell 说明。getShellProvider 无参调用取已初始化的单例。
      shellType: getShellProvider().type,
      // v1.2：当前项目全貌（runtime 持副本，每条 user turn 间隙刷新）。
      projectOverview: this.projectOverview,
    });
  }

  /**
   * v1.2：user turn 间隙刷新项目全貌静态段。
   *
   * best-effort、不阻塞返回：500ms 预算内对比指纹，变化时替换本副本并重建静态 prompt。
   * 重建只影响下一条消息的输入（runAgent 每轮开头经 getter 取最新静态 prompt），因此
   * 即使与下一条 user turn 并发，也不会破坏 API round 的请求一致性。
   */
  private async maybeRefreshProjectOverview(): Promise<void> {
    if (!this.deps.projectNavigation) return;
    const overviewService = this.deps.projectNavigation.service.getOverview();
    if (!overviewService) return;
    const fresh = await overviewService.getOverviewIfChanged().catch(() => null);
    if (fresh) {
      this.projectOverview = fresh;
      this.rebuildStaticSystemMessage();
    }
  }

  /**
   * v1.2.1：VSCode 入口调用，更新当前活动编辑器 + 最近打开文件。
   *
   * 静默赋值：与 `setProjectOverview` / `setModel` / `setPermissionMode` 同形态——
   * 不 emit 事件（这个状态是给 assembler 读的，不通知外部订阅者）。
   * 转非文件 URI（output:xxx）时由调用方把 activeEditor 置 null；recentFiles 保留。
   */
  setWorkspaceActivity(activity: import("./types.js").WorkspaceActivity | null): void {
    this.workspaceActivity = activity;
  }

  /** 读 activity（assembler 每轮调用前读）。 */
  getWorkspaceActivity(): import("./types.js").WorkspaceActivity | null {
    return this.workspaceActivity;
  }

  /**
   * 清空对话历史（仅内存，不删除 session log 文件）。
   * 对应 /clear 命令。
   */
  clearHistory(): void {
    this.history = [];
  }

  // ─── v1.0 MCP 管理面 ────────────────────────────────────────
  // VSCode 面板经这些方法操作活 runtime 内的 registry（CLI 无头命令则走
  // runtime/mcp.ts 的 openMcpController，不经 AgentRuntime）。所有返回给 UI
  // 的 server 视图都经过脱敏：config 里的 env/headers（可能含密钥）绝不离开 runtime。

  /**
   * 列出所有已登记 MCP server 的脱敏视图 + 当前工具清单。
   * 工具 schema 直接投影给 UI 展示（已是经内核清洗的描述符）。
   */
  listMcpServers(): Array<{
    server: import("./types.js").McpServerView;
    tools: import("../mcp/types.js").McpToolDescriptor[];
  }> {
    const registry = this.mcpRegistry;
    if (!registry) return [];
    return registry.listServers().map((handle) => ({
      server: this.toServerView(handle),
      tools: registry.listServerTools(handle.id),
    }));
  }

  /**
   * 反查一个工具名是否是 MCP 投影工具，返回 UI 展示所需的最小元数据
   * （server 名、readOnly/destructive 标记）。非 MCP 工具返回 null。
   */
  resolveMcpTool(fullName: string): {
    serverId: string;
    normalizedName: string;
    readOnly: boolean;
    destructive: boolean;
  } | null {
    const registry = this.mcpRegistry;
    if (!registry) return null;
    const resolved = registry.resolveTool(fullName);
    if (!resolved) return null;
    return {
      serverId: resolved.serverId,
      normalizedName: resolved.normalizedName,
      readOnly: resolved.tool.annotations?.readOnlyHint === true,
      destructive: resolved.tool.annotations?.destructiveHint === true,
    };
  }

  /** 把内核 handle 转成脱敏的可序列化视图。 */
  private toServerView(
    handle: import("../mcp/types.js").McpServerHandle,
  ): import("./types.js").McpServerView {
    const config = handle.config;
    const registry = this.mcpRegistry!;
    return {
      id: handle.id,
      normalizedName: handle.normalizedName,
      transport: config.transport,
      status: handle.status,
      endpoint: config.transport === "stdio" ? config.command : config.url,
      source: config.source,
      toolCount: registry.listServerTools(handle.id).length,
      oauth: config.transport === "http" && Boolean(config.oauth),
      ...(handle.error ? { error: handle.error } : {}),
      ...(handle.reason ? { reason: handle.reason } : {}),
    };
  }

  /** 连接（或重连）一个 server。未信任的 server 会停在 untrusted 状态。 */
  async connectMcpServer(id: string): Promise<void> {
    await this.mcpRegistry?.connectServer(id);
  }

  /**
   * 面板 Refresh：重连所有 failed server。各 server 切到 connecting 及后续终态会经
   * mcpServerStatus 事件由入口层（runtime-host）自动推快照，这里不直接推。
   * 返回被触发重连的 server id 列表，供 UI 给即时反馈。
   */
  refreshMcpServers(): string[] {
    return this.mcpRegistry?.refreshFailed() ?? [];
  }

  /** 断开一个 server 的连接（不卸载配置，下次启动仍会按 intent 连接）。 */
  async disconnectMcpServer(id: string): Promise<void> {
    await this.mcpRegistry?.disconnectServer(id);
  }

  /**
   * 触发 needs-auth server 的 OAuth 浏览器授权；成功后自动重连。
   * @returns 授权页 URL（UI 可据此提示"浏览器已打开"）。
   */
  async authenticateMcpServer(id: string, signal?: AbortSignal): Promise<{ authUrl: string } | null> {
    if (!this.mcpRegistry) return null;
    return this.mcpRegistry.triggerAuth(id, signal);
  }

  /**
   * 信任一个 server 并可选立即连接。
   * @param scope "persist" 写 mcp-trust.json（指纹匹配，跨会话免审批）；
   *              "session" 仅本 runtime 生命周期内放行（不落盘）。
   */
  async trustMcpServer(
    id: string,
    scope: "persist" | "session" = "persist",
    connect = true,
  ): Promise<void> {
    const registry = this.mcpRegistry;
    if (!registry) return;
    if (scope === "persist") {
      // 写指纹到 mcp-trust.json（全局 server 预信任，facade 内部对 global no-op）。
      persistMcpTrust(this.getWorkspaceRoot(), id);
    } else {
      registry.trustForSession(id);
    }
    if (connect) await registry.connectServer(id);
  }

  /** 拒绝/撤销信任：server 转 denied，清理所有投影工具并断开。 */
  async denyMcpServer(id: string): Promise<void> {
    const registry = this.mcpRegistry;
    if (!registry) return;
    // 先断开+清理（无论是否 connected，都要注销可能残留的 authenticate 占位工具），
    // 再把本机状态持久化为 denied，并由 markDenied 把 handle 纠正为 denied。
    await registry.disconnectServer(id);
    // 把本机状态写为 denied（mcp-state.json），下次启动不再弹审批。
    persistMcpEnabled(this.getWorkspaceRoot(), id, false, "denied");
    registry.markDenied(id);
  }

  /**
   * 本机禁用一个 server（manual）：断开并把状态置 disabled，写 mcp-state.json。
   * 与 deny 区分：manual 是用户主动关闭，重新 enable 不需重审信任。
   */
  async disableMcpServer(id: string): Promise<void> {
    const registry = this.mcpRegistry;
    if (!registry) return;
    // 无论当前是 connected / needs-auth / failed 都走 disconnectServer：它会注销残留的
    // 投影工具（含 needs-auth 的 authenticate 占位工具）、把状态置 disabled 并发事件
    // （onServerStatus 进而清理会话级 loadedSet）。之前这里只在 connected 时才断，导致
    // needs-auth server 禁用后占位工具残留、状态不刷新。
    await registry.disconnectServer(id);
    persistMcpEnabled(this.getWorkspaceRoot(), id, false, "manual");
  }

  /**
   * 重新启用一个被本机禁用/denied 的 server：清除本机状态，若已信任则直接重连，
   * 否则回到 untrusted 等待审批。
   */
  async enableMcpServer(id: string): Promise<void> {
    const registry = this.mcpRegistry;
    if (!registry) return;
    // 删除本机禁用条目（缺省即启用）。
    persistMcpEnabled(this.getWorkspaceRoot(), id, true);
    await registry.connectServer(id);
  }

  /**
   * 关闭 runtime，释放 session log 等资源。
   * 关闭后不能再调用 sendUserMessage / cancelTurn。
   *
   * v0.19：若有 turn 仍在跑，先中断它（边界场景 #13），避免 close 后 turn 继续向
   * 已移除的 listeners 发事件（Node EE 无 error 监听时 emit 会抛）。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    // 先中断进行中的 turn（若有）；cancelTurn 在 closed 置 true 之前调用，不会被拒。
    if (this.current) {
      try {
        await this.cancelTurn("runtime_closed");
      } catch {
        // 中断失败不阻断 close；turn 会被后续 removeAllListeners 隔离。
      }
    }
    this.closed = true;
    this.events.removeAllListeners();
    // 兜底刷盘：用户切了模型却没再发一轮就关闭时，没有 recordTurn 来 flush 模型元数据，
    // 这里补上，保证会话列表展示的模型是最新值。
    await this.runningSession.flushPendingModelMeta();
    await this.runningSession.sessionLog.close();
    // v1.0：MCP 常驻服务。
    // - detach() 只把本 runtime 投影进 ToolRegistry 的 MCP 工具/元工具清空，不掐连接；
    // - 仅当 registry 是本 runtime 自建（CLI 交互路径 ownsService=true）才 dispose 真正关闭
    //   连接。VSCode 下服务由宿主拥有、跨 runtime 复用，不能随会话 close 销毁。
    if (this.deps.mcp) {
      this.deps.mcp.attachment.detach();
      if (this.deps.mcp.ownsService) {
        await this.deps.mcp.service.dispose();
      }
    }
    // v1.1 LSP：先 detach 工具附件（从本 runtime ToolRegistry 注销 `lsp`）和状态监听；
    // 仅当 service 由本 runtime 自建（CLI 路径 ownsService=true）才 stop 关闭所有 language
    // server 进程。VSCode 下服务由宿主拥有、跨 runtime 复用，不能随会话 close 销毁。
    if (this.deps.lsp) {
      this.detachLspListeners?.();
      this.detachLspListeners = null;
      this.deps.lsp.attachment.detach();
      if (this.deps.lsp.ownsService) {
        await this.deps.lsp.service.stop();
      }
    }
    // v1.2 项目导航：先 detach 工具附件（从本 runtime ToolRegistry 注销 find_file /
    // project_overview / lsp_diagnostics）；仅当 service 由本 runtime 自建（CLI 路径
    // ownsService=true）才 stop 释放轮询定时器。VSCode 下服务由宿主拥有、跨 runtime 复用。
    if (this.deps.projectNavigation) {
      this.deps.projectNavigation.attachment.detach();
      if (this.deps.projectNavigation.ownsService) {
        await this.deps.projectNavigation.service.stop();
      }
    }
  }
}

/** 严格识别文件写入工具的成功 metadata，避免 write_memory 等含 path 的工具误触。 */
function readFileWriteMetadata(
  metadata: Record<string, unknown> | undefined,
): {
  path: string;
  created: boolean;
  oldSizeBytes?: number;
  newSizeBytes?: number;
  approvalStatus: "approved";
} | null {
  if (!metadata || metadata.approvalStatus !== "approved" || typeof metadata.path !== "string") {
    return null;
  }
  if (metadata.oldSizeBytes !== undefined && typeof metadata.oldSizeBytes !== "number") return null;
  if (metadata.newSizeBytes !== undefined && typeof metadata.newSizeBytes !== "number") return null;
  return {
    path: metadata.path,
    created: metadata.created === true,
    ...(typeof metadata.oldSizeBytes === "number" ? { oldSizeBytes: metadata.oldSizeBytes } : {}),
    ...(typeof metadata.newSizeBytes === "number" ? { newSizeBytes: metadata.newSizeBytes } : {}),
    approvalStatus: "approved",
  };
}

/** 严格识别 bash 完成 metadata；非零 exitCode 仍是有效命令完成事件。 */
function readBashMetadata(
  metadata: Record<string, unknown> | undefined,
): {
  text: string;
  riskLevel: string;
  exitCode: number | null;
  timedOut: boolean;
} | null {
  if (
    !metadata ||
    typeof metadata.command !== "string" ||
    typeof metadata.riskLevel !== "string" ||
    (metadata.exitCode !== null && typeof metadata.exitCode !== "number") ||
    typeof metadata.timedOut !== "boolean"
  ) {
    return null;
  }
  return {
    text: metadata.command,
    riskLevel: metadata.riskLevel,
    exitCode: metadata.exitCode,
    timedOut: metadata.timedOut,
  };
}

function isFileWriteTool(name: string): boolean {
  return name === "edit_file" || name === "write_file";
}

/**
 * v1.2.1 PR 3：从 grep 工具结果 content（`<path>:<line>:<text>\n...`）解析出
 * 命中计数（按 path 聚合）。trim 前缀 "Result truncated: ..." 与尾部 "Skipped N
 * files ..." 文本不影响匹配——它们不包含 `<path>:<line>` 形式。
 *
 * 单文件最大命中 200 行（受 MAX_GREP_MATCHES 限制），所以 size 始终很小。
 *
 * @returns `Map<path, count>` 按命中数累加。
 */
function aggregateGrepHits(content: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of content.split("\n")) {
    // 锚定 `<path>:<line>:<text>` 形式。path 不含换行/空字符；line 是正整数。
    // 跳过截断/跳过提示行（不含 :line: 形态）。
    const m = /^([^:\n]+):(\d+):/.exec(line);
    if (!m) continue;
    const path = m[1]!;
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return counts;
}

/**
 * beforeToolCall 只给外部脚本必要摘要。文件内容、替换文本等大字段不直接发送，
 * 既降低敏感信息暴露，也让 stdin 上下文大小可控。
 */
function summarizeToolInput(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const raw = input as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of ["path", "command", "query", "url", "name"]) {
    const value = raw[key];
    if (typeof value === "string") summary[key] = value.slice(0, 2_000);
  }
  return summary;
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
 * 识别 enter/exit_plan_mode 工具写入的模式变更 metadata。
 *
 * 严格校验字段类型，避免其他工具碰巧带了同名字段误触发模式切换事件。
 * 合法的 PermissionMode 取值由 gate/types 定义，这里只做字符串白名单校验。
 */
const PERMISSION_MODES = new Set([
  "default",
  "dontAsk",
  "acceptEdits",
  "bypassPermissions",
  "plan",
]);
function readPlanModeChange(
  metadata: Record<string, unknown> | undefined,
): { from: PermissionMode; to: PermissionMode; reason: string } | null {
  if (!metadata || metadata.kind !== "plan_mode_change") return null;
  const { from, to, reason } = metadata;
  if (
    typeof from !== "string" ||
    typeof to !== "string" ||
    !PERMISSION_MODES.has(from) ||
    !PERMISSION_MODES.has(to)
  ) {
    return null;
  }
  return {
    from: from as PermissionMode,
    to: to as PermissionMode,
    reason: typeof reason === "string" ? reason : "tool_call",
  };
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

/**
 * v0.19 Turn 状态机合法转换表（design v0.19 §4.2）。
 *
 * 显式列举所有合法转换，其余一律视为编程错误（在 transition() 中抛错），
 * 帮助尽早发现状态错乱（例如 aborting 下又收到 turnComplete）。
 *
 * 要点：
 * - idle / error 都能开新 turn（-> running）；error 仅多一个错误条显示。
 * - running <-> waiting_permission 可来回（每遇需确认工具暂停、审批后恢复）。
 * - aborting 是单向终途过渡态：只能走向 idle（清理成功）或 error（清理失败），绝不回 running。
 * - running / waiting_permission 都能因异常 -> error，或因中断 -> aborting。
 */
const ALLOWED_TRANSITIONS: Record<TurnStatus, TurnStatus[]> = {
  idle: ["running"],
  running: ["idle", "waiting_permission", "error", "aborting"],
  waiting_permission: ["running", "aborting", "error"],
  aborting: ["idle", "error"],
  error: ["running"],
};

/**
 * 生成 turn id，写入 session log 用于 replay/审计定位 turn 边界。
 *
 * 与 generateMessageId 同构（时间戳 + 随机），前缀 "turn-" 便于在日志里区分。
 */
function generateTurnId(): string {
  return `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 把内核的 ResolvedModel 转成可序列化、可跨 runtime 边界传输的 RuntimeModelInfo。
 *
 * ResolvedModel 持有 LlmProvider 实例（不可序列化、UI 不需要）；UI 只需要规范 ref
 * 和展示用的 id。ref 用 modelId（jsonc 别名）而非 upstreamModelId，保证它能原样回传给
 * setModel() 再次解析。
 */
function toModelInfo(m: ResolvedModel): RuntimeModelInfo {
  return {
    ref: `${m.providerId}/${m.modelId}`,
    providerId: m.providerId,
    modelId: m.modelId,
    upstreamModelId: m.upstreamModelId,
  };
}
