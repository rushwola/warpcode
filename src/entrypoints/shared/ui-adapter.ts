/**
 * RuntimeToUiAdapter：桥接 AgentRuntime 和 InteractionPort。
 *
 * 这是入口层（CLI/TUI）和 runtime 契约层之间的双向适配器：
 *
 *   ┌──────────────┐    UiEvent     ┌──────────────────┐
 *   │  UI (CLI/TUI) │ ──────────────→│ InteractionPort  │
 *   │              │ ←──────────────│                  │
 *   └──────────────┘  UserInputEvent└──────────────────┘
 *                                          ↑
 *                                    RuntimeToUiAdapter
 *                                          ↓
 *                                 ┌──────────────────┐
 *                                 │   AgentRuntime   │
 *                                 │  (RuntimeEvents) │
 *                                 └──────────────────┘
 *
 * 核心职责：
 * 1. 订阅 AgentRuntime.events（RuntimeEvents），转换为 UiEvent 推送给 InteractionPort
 * 2. 从 InteractionPort.input 消费 UserInputEvent，调用 AgentRuntime 对应方法
 *
 * 为什么需要这层适配：
 * - RuntimeEvents 携带 LLM 原始结构（LlmToolCallContent 等），UiEvent 是展示语义
 * - 需要在边界计算工具耗时、格式化摘要、跟踪权限请求 ID
 * - 避免死锁：sendUserMessage 内部会触发 permissionRequested，不能用 await
 *
 * 使用方法：
 * ```ts
 * const adapter = new RuntimeToUiAdapter(runtime, port);
 * await adapter.start();  // 阻塞直到 port 发出 interrupt/exit
 * adapter.stop();
 * ```
 *
 * v0.16 过渡设计：AgentRuntime 本身不感知 InteractionPort，适配器在两者间翻译。
 * 未来 CLI 迁移到 InteractionPort 后可考虑让 AgentRuntime 直接 emit UiEvent。
 */

import type { AgentRuntime } from "../../runtime/index.js";
import type { RuntimeEvents, MemoryEntry } from "../../runtime/types.js";
import type {
  InteractionPort,
  UiEvent,
  UserInputEvent,
} from "./interaction-port.js";
import { TypedEventEmitter } from "../../runtime/index.js";

// ─── 工具摘要格式化 ──────────────────────────────────────────────

/**
 * 工具输入摘要格式化：把工具调用的原始参数转为 UI 展示的短文本。
 *
 * 纯函数，不依赖 runtime 状态。每个工具的摘要策略不同：
 * - 文件操作（read_file/edit_file/write_file）：显示路径
 * - bash：截断命令到 40 字符
 * - web_search：显示查询字符串
 * - update_todo：显示条目数
 * - 未知工具：尝试提取 path/command/query/url/name 等常见字段
 *
 * 注意：这里只提取展示需要的字段，不暴露文件内容、oldStr/newStr 等大字段。
 */
export function summarizeToolInputForUi(
  name: string,
  input: unknown,
): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return name;
  }
  const raw = input as Record<string, unknown>;

  switch (name) {
    case "read_file":
    case "edit_file":
    case "write_file": {
      // 文件操作：展示路径，不展示内容/替换文本
      const p = typeof raw.path === "string" ? raw.path : "";
      return p;
    }
    case "list_files": {
      const p = typeof raw.path === "string" ? raw.path : ".";
      return p;
    }
    case "glob": {
      // glob 模式串
      const pattern = typeof raw.pattern === "string" ? raw.pattern : "";
      return pattern;
    }
    case "grep": {
      const pattern = typeof raw.pattern === "string" ? raw.pattern : "";
      const include = typeof raw.include === "string" ? raw.include : "";
      return include ? `"${pattern}" in ${include}` : `"${pattern}"`;
    }
    case "bash": {
      // bash 命令截断到 40 字符，避免长命令占满 UI
      const cmd = typeof raw.command === "string" ? raw.command : "";
      return cmd.length > 40 ? cmd.slice(0, 40) + "…" : cmd;
    }
    case "web_search": {
      const q = typeof raw.query === "string" ? raw.query : "";
      return `"${q.length > 30 ? q.slice(0, 30) + "…" : q}"`;
    }
    case "web_fetch": {
      // URL 截断到 50 字符
      const url = typeof raw.url === "string" ? raw.url : "";
      return url.length > 50 ? url.slice(0, 50) + "…" : url;
    }
    case "update_todo": {
      const items = Array.isArray(raw.items) ? raw.items.length : 0;
      return `${items} items`;
    }
    case "run_subagent": {
      // 子代理：展示任务数量
      const tasks = Array.isArray(raw.tasks) ? raw.tasks.length : 0;
      return tasks > 0 ? `${tasks} tasks` : "subagent";
    }
    case "write_memory": {
      // 记忆保存：展示 slug 和分类
      const slug = typeof raw.slug === "string" ? raw.slug : "";
      const type = typeof raw.type === "string" ? raw.type : "";
      return type ? `${slug} (${type})` : slug;
    }
    case "skill": {
      const skillName = typeof raw.name === "string" ? raw.name : "";
      return skillName;
    }
    case "enter_plan_mode":
      return "enter plan mode";
    case "exit_plan_mode":
      return "submit plan";
    default: {
      // 未知工具：提取常见字段作为 fallback
      const parts: string[] = [];
      for (const key of ["path", "command", "query", "url", "name"]) {
        const val = raw[key];
        if (typeof val === "string") {
          parts.push(val.slice(0, 30));
        }
      }
      return parts.length > 0 ? parts.join(" ") : name;
    }
  }
}

/**
 * 工具结果摘要格式化：把工具执行结果转为 UI 展示的短文本。
 *
 * 优先使用 metadata 中的结构化信息（更精确），fallback 从 content 提取首行。
 * - bash：显示命令 + exit code 或 timed out
 * - glob：显示匹配文件数
 * - read_file：显示路径 + 行数
 * - 其他字符串结果：取首行截断到 60 字符
 * - 数组结果：显示条目数
 */
export function summarizeToolResultForUi(
  name: string,
  content: unknown,
  metadata: Record<string, unknown> | undefined,
): string {
  // 优先从 metadata 提取结构化摘要
  if (metadata) {
    if (name === "bash") {
      const exitCode = metadata.exitCode;
      const timedOut = metadata.timedOut === true;
      const cmd = typeof metadata.command === "string" ? metadata.command : "";
      const shortCmd = cmd.length > 30 ? cmd.slice(0, 30) + "…" : cmd;
      if (timedOut) return `${shortCmd} (timed out)`;
      if (typeof exitCode === "number") {
        return exitCode === 0 ? shortCmd : `${shortCmd} (exit ${exitCode})`;
      }
    }
    if (name === "glob") {
      const count = Array.isArray(content) ? content.length : 0;
      const pattern = typeof metadata.pattern === "string" ? metadata.pattern : "";
      return pattern ? `${pattern} (${count} files)` : `${count} files`;
    }
    if (name === "read_file") {
      // 从返回内容计算行数
      const text = typeof content === "string" ? content : "";
      const lines = text.split("\n").length;
      const p = typeof metadata.path === "string" ? metadata.path : "";
      return `${p} (${lines} lines)`;
    }
  }

  // Fallback：从 content 提取首行文本
  if (typeof content === "string") {
    const firstLine = content.split("\n")[0] ?? "";
    if (firstLine.length > 60) return firstLine.slice(0, 60) + "…";
    return firstLine || "(no output)";
  }
  if (Array.isArray(content)) {
    if (name === "glob") return `${content.length} files`;
    if (name === "grep") return `${content.length} matches`;
    if (name === "list_files") return `${content.length} entries`;
    return `${content.length} results`;
  }
  return "(done)";
}

// ─── Metadata 检测函数 ─────────────────────────────────────────

/**
 * 从 toolResult metadata 中识别 write_memory 的结构化结果。
 *
 * 逻辑与 agent-runtime.ts 中的 readMemoryWrittenEntry 一致，但在此独立实现
 * 以避免 entrypoints → runtime 内部的反向依赖。严格校验所有字段类型。
 */
function readMemoryWrittenEntry(
  metadata: Record<string, unknown> | undefined,
): MemoryEntry | null {
  if (!metadata || metadata.kind !== "memory_written") return null;
  const raw = metadata.entry;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  // 严格校验所有必需字段的类型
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

  // type 必须是四种合法分类之一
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
 * 从 toolResult metadata 中识别 skill_loaded/skill_unloaded 事件。
 * skill tool 执行后在 metadata 中标记 kind，adapter 在此提取并转为 UiEvent。
 */
function readSkillChange(
  metadata: Record<string, unknown> | undefined,
): { kind: "loaded"; name: string } | { kind: "unloaded" } | null {
  if (!metadata) return null;
  if (metadata.kind === "skill_unloaded") return { kind: "unloaded" };
  if (metadata.kind === "skill_loaded" && typeof metadata.name === "string") {
    return { kind: "loaded", name: metadata.name as string };
  }
  return null;
}

/**
 * 从工具失败结果中提取错误摘要（首行，最多 200 字符）。
 */
function extractToolError(content: unknown): string {
  if (typeof content === "string") {
    const firstLine = content.split("\n")[0] ?? "";
    return firstLine.length > 200 ? firstLine.slice(0, 200) + "…" : firstLine;
  }
  return "Tool failed";
}

/**
 * 格式化技能列表为展示文本（用于 /skill list 命令）。
 */
function formatSkillList(
  skills: Array<{
    name: string;
    description: string;
    source: string;
    userInvocable: boolean;
    active: boolean;
  }>,
): string {
  if (skills.length === 0) return "No skills available.";
  const lines = ["Available skills:"];
  for (const skill of skills) {
    const active = skill.active ? " *" : "";
    const visibility = skill.userInvocable ? "" : " (model-only)";
    lines.push(
      `  /skill ${skill.name}${active} - ${skill.description} [${skill.source}]${visibility}`,
    );
  }
  return lines.join("\n");
}

// ─── Adapter 主类 ───────────────────────────────────────────────

export class RuntimeToUiAdapter {
  /** runtime.events.on() 返回的取消订阅函数，stop() 时统一调用 */
  private readonly unsubscribers: Array<() => void> = [];

  /**
   * 以下三个 Map 在 toolCall → toolResult 之间跟踪工具调用状态：
   *
   * LlmToolResultContent 只携带 toolCallId，不携带工具名和开始时间。
   * adapter 需要在 toolCall 时记录这些信息，toolResult 到达时查找配对。
   *
   * toolStartTimes: toolCallId → Date.now()，计算 durationMs
   * toolNames:      toolCallId → 工具名（如 "read_file"）
   * toolInputs:     toolCallId → 原始输入（保留以备扩展，当前未直接使用）
   */
  private readonly toolStartTimes = new Map<string, number>();
  private readonly toolNames = new Map<string, string>();
  private readonly toolInputs = new Map<string, unknown>();

  /**
   * 等待用户应答的权限请求。
   * key 是 adapter 生成的 requestId（perm-1, perm-2, ...），
   * value 是 runtime 提供的 approve()/deny() 回调。
   *
   * 为什么用 requestId 而不是直接把回调传给 UI：
   * - InteractionPort 的 UiEvent/UserInputEvent 是可序列化的纯数据
   * - UI 层不持有 runtime 的回调对象，解耦更彻底
   */
  private readonly pendingPermissions = new Map<
    string,
    { approve(): void; deny(): void }
  >();

  /** 权限请求序号计数器 */
  private permissionRequestSeq = 0;

  /** 是否已停止，用于中断消费循环 */
  private stopped = false;

  constructor(
    private readonly runtime: AgentRuntime,
    private readonly port: InteractionPort,
  ) {}

  /**
   * 启动适配器。
   *
   * 1. bindRuntimeEvents()：订阅所有 runtime 事件，转为 UiEvent
   * 2. consumeUserInput()：阻塞消费 UserInputEvent，调用 runtime 方法
   *
   * 当 port.input 流结束（收到 interrupt 事件或 port.close()）时 resolve。
   */
  async start(): Promise<void> {
    this.bindRuntimeEvents();
    await this.consumeUserInput();
  }

  /**
   * 订阅所有 RuntimeEvents，转换为 UiEvent 推送到 port。
   *
   * 使用内部 on() 辅助函数自动收集 unsubscriber，stop() 时统一清理。
   */
  private bindRuntimeEvents(): void {
    /** 订阅单个事件并记录取消订阅函数 */
    const on = <E extends keyof RuntimeEvents>(
      event: E,
      handler: (...args: RuntimeEvents[E]) => void,
    ) => {
      this.unsubscribers.push(this.runtime.events.on(event, handler));
    };

    // ─── 模型流式文本增量 → assistant_text_delta ──────────
    on("textDelta", (text) => {
      this.port.emit({ type: "assistant_text_delta", text });
    });

    // ─── 工具调用开始 → tool_started + status_changed(tooling) ──
    // 记录工具调用的开始时间、名称、输入，供 toolResult 时计算耗时
    // enter_plan_mode / exit_plan_mode 不显示工具状态行：
    // - enter_plan_mode 的效果由状态行 "⏸ Plan Mode" 体现
    // - exit_plan_mode 的效果由权限审批卡片体现，再显示工具状态行是重复噪音
    on("toolCall", (toolCall) => {
      this.toolStartTimes.set(toolCall.id, Date.now());
      this.toolNames.set(toolCall.id, toolCall.name);
      this.toolInputs.set(toolCall.id, toolCall.input);

      // enter_plan_mode / exit_plan_mode 的 UI 由模式指示器和审批卡片体现，不显示工具状态行。
      // update_todo 是内部状态工具，TodoPanel 已展示 todo 列表，工具结果不需要显示。
      const isInternalTool =
        toolCall.name === "enter_plan_mode" ||
        toolCall.name === "exit_plan_mode" ||
        toolCall.name === "update_todo";

      if (!isInternalTool) {
        this.port.emit({
          type: "tool_started",
          toolCallId: toolCall.id,
          name: toolCall.name,
          summary: summarizeToolInputForUi(toolCall.name, toolCall.input),
        });
      }
      // v0.19：status 由 runtime statusChanged 单点广播，不再在此推导 tooling。
    });

    // ─── 工具调用完成 → tool_succeeded / tool_failed ──────
    // 从 toolCall 时记录的 startTime 计算 durationMs
    // 从 toolNames 查找工具名（toolResult 本身不携带 name）
    // 同时检测 metadata 中的 memory/skill 事件
    on("toolResult", (toolResult) => {
      const startTime = this.toolStartTimes.get(toolResult.toolCallId);
      const durationMs = startTime ? Date.now() - startTime : 0;
      const toolName = this.toolNames.get(toolResult.toolCallId) ?? "unknown";
      // 清理已完成的跟踪数据
      this.toolStartTimes.delete(toolResult.toolCallId);
      this.toolNames.delete(toolResult.toolCallId);
      this.toolInputs.delete(toolResult.toolCallId);

      // enter_plan_mode / exit_plan_mode / update_todo 不显示工具状态行
      // （由模式指示器、审批卡片和 TodoPanel 体现）
      const isInternalTool =
        toolName === "enter_plan_mode" ||
        toolName === "exit_plan_mode" ||
        toolName === "update_todo";

      if (!isInternalTool) {
        if (toolResult.isError) {
          this.port.emit({
            type: "tool_failed",
            toolCallId: toolResult.toolCallId,
            name: toolName,
            error: extractToolError(toolResult.content),
            durationMs,
          });
        } else {
          this.port.emit({
            type: "tool_succeeded",
            toolCallId: toolResult.toolCallId,
            name: toolName,
            summary: summarizeToolResultForUi(
              toolName,
              toolResult.content,
              toolResult.metadata as Record<string, unknown> | undefined,
            ),
            durationMs,
          });
        }
      }

      // 检测 metadata 中的副作用事件（memory/skill）并转为对应 UiEvent
      const metadata = toolResult.metadata as
        | Record<string, unknown>
        | undefined;

      const memoryEntry = readMemoryWrittenEntry(metadata);
      if (memoryEntry) {
        this.port.emit({ type: "memory_saved", entry: memoryEntry });
      }

      const skillChange = readSkillChange(metadata);
      if (skillChange) {
        if (skillChange.kind === "loaded") {
          this.port.emit({ type: "skill_loaded", name: skillChange.name });
        } else {
          this.port.emit({ type: "skill_unloaded" });
        }
      }
    });

    // ─── Todo 状态更新 ────────────────────────────────────
    on("todoUpdated", (items) => {
      this.port.emit({ type: "todo_updated", items });
    });

    // ─── Token 用量统计 ──────────────────────────────────
    on("usage", (usage) => {
      this.port.emit({ type: "usage_updated", usage });
    });

    // ─── 上下文窗口裁剪 ──────────────────────────────────
    on("contextTrimmed", (result) => {
      this.port.emit({
        type: "context_trimmed",
        before: result.tokenCountBeforeTrim,
        after: result.tokenCount,
        trimmed: result.messagesTrimmed,
      });
    });

    // ─── 权限请求 ────────────────────────────────────────
    // 生成唯一 requestId，保存 approve/deny 回调到 pendingPermissions，
    // 通过 permission_requested 事件通知 UI 显示模态框。
    // UI 应答后通过 UserInputEvent(permission_response) 携带 requestId 回来。
    on("permissionRequested", (prompt, response) => {
      const requestId = `perm-${++this.permissionRequestSeq}`;
      this.pendingPermissions.set(requestId, response);
      this.port.emit({ type: "permission_requested", requestId, prompt });
      // v0.19：status 由 runtime statusChanged 单点广播，不再在此推导 waiting_permission。
    });

    // ─── 用户轮次完成 ────────────────────────────────────
    // agent 回答完毕，通知 UI：assistant 消息结束 + 轮次计数
    on("turnComplete", (result) => {
      this.port.emit({ type: "assistant_message_complete" });
      this.port.emit({
        type: "turn_completed",
        turnCount: result.turnCount,
        stopReason: result.stopReason,
      });
      // v0.19：status 由 runtime statusChanged 单点广播，不再在此推导 idle。
    });

    // v0.19：turn 被中断 -> 标记 streaming 结束（与 turnComplete 一致），避免 TUI 永远显示 typing。
    // CLI/TUI 不实现中断重发，仅做最小适配（statusChanged 已切回 idle）。
    on("turnAborted", () => {
      this.port.emit({ type: "assistant_message_complete" });
    });

    // ─── Provider/Agent 错误 ─────────────────────────────
    on("error", (message) => {
      this.port.emit({ type: "error_occurred", message });
      // v0.19：status 由 runtime statusChanged 单点广播，不再在此推导 error。
    });

    // ─── v0.19：turn 状态机权威 status（唯一真相源） ──────
    // 取代原先在 toolCall/permissionRequested/turnComplete/error/user_message 各处
    // 推导 status 的分散逻辑；CLI/TUI 只订阅、不再推导。
    on("statusChanged", (status) => {
      this.port.emit({ type: "status_changed", status });
    });

    // ─── 技能加载/卸载 ───────────────────────────────────
    // 注意：skill tool 执行产生的 skill 事件已在 toolResult 中处理，
    // 这里处理的是用户通过 /skill 命令直接调用 runtime.loadSkill() 的情况
    on("skillLoaded", (name) => {
      this.port.emit({ type: "skill_loaded", name });
    });
    on("skillUnloaded", () => {
      this.port.emit({ type: "skill_unloaded" });
    });

    // ─── 记忆写入（runtime 层直接发出，非 toolResult 路径） ──
    on("memoryWritten", (entry) => {
      this.port.emit({ type: "memory_saved", entry });
    });

    // ─── Hook 执行观察 ───────────────────────────────────
    on("hookExecuted", (result) => {
      this.port.emit({ type: "hook_executed", result });
    });

    // ─── v0.16.1 Plan Mode：权限模式切换 ────────────────
    // 覆盖 /plan、/normal 命令和 enter/exit_plan_mode 工具两条路径，统一转发给 UI。
    on("modeChanged", (mode) => {
      this.port.emit({ type: "mode_changed", mode });
    });
  }

  /**
   * 消费用户输入事件，调用 runtime 方法。
   *
   * 用 for-await-of 循环从 port.input 读取 UserInputEvent，逐条处理。
   * interrupt/exit 命令或 input 流结束时返回。
   *
   * ⚠️ 关键设计：sendUserMessage 不能 await，否则会死锁！
   *
   * 死锁场景：
   * 1. consumeUserInput 调用 await runtime.sendUserMessage(text)
   * 2. sendUserMessage 内部执行工具，触发 permissionRequested 事件
   * 3. UI 显示模态框，用户按 A/D，发送 permission_response 到 port.input
   * 4. 但 for-await 循环卡在 await sendUserMessage 上，无法读取下一个 input 事件
   * 5. sendUserMessage 等 permission_response → for-await 等 sendUserMessage → 死锁
   *
   * 解决方案：void sendUserMessage() fire-and-forget，
   * 让 for-await 循环立刻继续消费后续事件（包括 permission_response）。
   * 错误通过 .catch() 转为 error_occurred 事件。
   */
  private async consumeUserInput(): Promise<void> {
    for await (const event of this.port.input) {
      if (this.stopped) break;

      switch (event.type) {
        case "user_message": {
          // 通知 UI 用户消息已发送。v0.19：status 变迁由 runtime statusChanged 广播，
          // 不再在此推导 thinking（runtime 进入 running 时会发 statusChanged）。
          this.port.emit({ type: "user_message", text: event.text });
          // fire-and-forget：不 await，避免权限应答死锁
          void this.runtime.sendUserMessage(event.text).catch((error) => {
            const message =
              error instanceof Error ? error.message : String(error);
            this.port.emit({ type: "error_occurred", message });
            // v0.19：status 由 runtime statusChanged 广播，不再在此推导 error。
            // （并发 send 抛 RuntimeBusyError 时也走这里，message 已说明原因。）
          });
          break;
        }

        case "permission_response": {
          // 从 pendingPermissions 查找对应的 approve/deny 回调并调用
          const pending = this.pendingPermissions.get(event.requestId);
          if (pending) {
            if (event.approved) {
              pending.approve();
            } else {
              pending.deny();
            }
            this.pendingPermissions.delete(event.requestId);
            this.port.emit({
              type: "permission_resolved",
              requestId: event.requestId,
              approved: event.approved,
            });
          }
          break;
        }

        case "command": {
          await this.handleCommand(event.command);
          break;
        }

        case "load_skill": {
          // 用户通过 /skill <name> 加载技能
          try {
            await this.runtime.loadSkill(event.name);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            this.port.emit({ type: "error_occurred", message });
          }
          break;
        }

        case "interrupt": {
          // Ctrl+C 或 /exit → 结束消费循环
          return;
        }

        case "set_mode": {
          // /plan、/normal 命令切换权限模式；runtime 内部发射 modeChanged，
          // 再由 bindRuntimeEvents 转回 mode_changed UiEvent 更新 UI。
          this.runtime.setPermissionMode(event.mode, "user_command");
          break;
        }
      }
    }
  }

  /**
   * 处理斜杠命令。
   *
   * - clear：调用 runtime.clearHistory()，不清空 UI（TUI 层自行处理）
   * - exit：空操作，interrupt 事件已在 consumeUserInput 中处理返回
   * - skill_unload：调用 runtime.unloadSkill()
   * - skill_list：获取技能列表并格式化为 assistant_text_delta 发送给 UI
   */
  private async handleCommand(
    command: "clear" | "exit" | "skill_list" | "skill_unload",
  ): Promise<void> {
    switch (command) {
      case "clear":
        this.runtime.clearHistory();
        // 不发送 UiEvent——TUI 层自行处理本地清空（messages/activities）
        break;
      case "exit":
        return; // consumeUserInput 通过 interrupt 事件退出
      case "skill_unload":
        this.runtime.unloadSkill();
        break;
      case "skill_list": {
        // 把技能列表格式化为文本，伪装成 assistant 消息发送给 UI 显示
        const skills = this.runtime.getSkills().map((s) => ({
          name: s.name,
          description: s.description,
          source: s.source,
          userInvocable: s.userInvocable,
          active: s.active,
        }));
        this.port.emit({
          type: "assistant_text_delta",
          text: formatSkillList(skills),
        });
        this.port.emit({ type: "assistant_message_complete" });
        break;
      }
    }
  }

  /**
   * 停止适配器：取消所有事件订阅，清理内部状态。
   * 通常在用户退出（Ctrl+C）时调用。
   */
  stop(): void {
    this.stopped = true;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.toolStartTimes.clear();
    this.toolNames.clear();
    this.toolInputs.clear();
    this.pendingPermissions.clear();
  }
}
