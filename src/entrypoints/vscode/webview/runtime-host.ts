/**
 * VscodeRuntimeHost — owns an AgentRuntime instance for a workspace and
 * bridges its events to/from the webview.
 *
 * The provider calls send() with messages from the webview; this host
 * invokes the corresponding runtime method. Runtime events are forwarded
 * to the webview as JSON-serializable messages.
 */

import { createRuntime } from "../../../runtime/index.js";
import { log, error } from "../logger.js";
import type { AgentRuntime } from "../../../runtime/agent-runtime.js";
import type {
  PermissionPrompt,
  PermissionMode,
  TodoItem,
  LlmUsage,
  LlmToolCallContent,
  LlmToolResultContent,
  LlmMessage,
} from "../../../runtime/types.js";
import { readSessionMetadata } from "../../../persistence/session-metadata.js";
import type { SessionMetadata } from "../../../persistence/session-metadata.js";
import type { UiSettings } from "../ui-settings.js";

/** UI 设置在消息中传输的格式（与 UiSettings 同形，这里单独定义是为了
    避免 circular import 或跨层依赖问题）。 */
export type UiSettingsPayload = UiSettings;

/** Messages sent from the runtime host to the webview. */
export type HostToWebviewMessage =
  | { type: "user_message"; text: string }
  | { type: "assistant_delta"; text: string }
  | { type: "assistant_done" }
  | {
      type: "tool_started";
      toolCallId: string;
      name: string;
      input: unknown;
    }
  | {
      type: "tool_finished";
      toolCallId: string;
      name: string;
      isError: boolean;
      content: string;
      durationMs: number;
    }
  | { type: "todo_updated"; items: TodoItem[] }
  | {
      type: "permission_requested";
      requestId: string;
      prompt: PermissionPrompt;
    }
  | { type: "permission_resolved"; requestId: string; approved: boolean }
  | { type: "status"; status: "idle" | "thinking" | "tooling" | "waiting_permission" | "error" }
  | { type: "usage"; usage: LlmUsage }
  | { type: "turn_complete"; turnCount: number; stopReason: string }
  | { type: "error"; message: string }
  | { type: "mode_changed"; mode: PermissionMode }
  | { type: "runtime_ready" }
  | { type: "runtime_failed"; error: string }
  | { type: "config_saved" }
  /** 对 get_config 的响应，包含当前所有配置值和配置文件路径。 */
  | { type: "config_data"; model: string; baseUrl: string; apiKey: string; provider: string; configPath: string }
  /** Webview 加载时由 host 下发一次，携带版本号、UI 设置等元信息。 */
  | { type: "initial_state"; version: string; uiSettings: UiSettingsPayload }
  /** 对 list_sessions 的响应，返回所有会话列表。 */
  | { type: "session_list"; sessions: SessionMetadata[] }
  /** 切换/新建会话成功，返回新会话 ID 和名称。 */
  | { type: "session_switched"; sessionId: string; name: string | null }
  /** 重命名当前会话成功（只在重命名的是当前会话时发）。 */
  | { type: "session_renamed"; name: string | null }
  /** 对 get_ui_settings 的响应，返回 UI 外观设置。 */
  | { type: "ui_settings_data"; settings: UiSettingsPayload }
  /** UI 设置保存成功。 */
  | { type: "ui_settings_saved" };

/** Messages sent from the webview to the runtime host. */
export type WebviewToHostMessage =
  | { type: "send_message"; text: string }
  | { type: "permission_response"; requestId: string; approved: boolean }
  | { type: "cancel" }
  | { type: "clear" }
  | { type: "set_mode"; mode: PermissionMode }
  | { type: "open_file"; path: string; line?: number }
  | { type: "show_terminal" }
  | { type: "get_config" }
  | { type: "save_config"; model: string; baseUrl: string; apiKey: string; provider: string }
  | { type: "list_sessions" }
  | { type: "resume_session"; sessionId: string }
  | { type: "new_session"; name?: string }
  | { type: "rename_session"; sessionId: string; name: string }
  | { type: "delete_session"; sessionId: string }
  | { type: "clear_sessions" }
  | { type: "get_ui_settings" }
  | { type: "save_ui_settings"; settings: Partial<UiSettingsPayload> }
  /** Webview 加载完成后主动发送，host 据此回发 initial_state。
   *  用请求-响应模式替代 host 主动推送，保证 Cmd+R 重载后也能拿到初始数据。 */
  | { type: "webview_ready" };

export class VscodeRuntimeHost {
  private runtime: AgentRuntime | undefined;
  private starting: Promise<void> | undefined;
  /** Pending permission responses keyed by requestId; resolves when webview replies. */
  private pendingPermissions = new Map<
    string,
    (approved: boolean) => void
  >();
  /** Recent tool calls, keyed by toolCallId, so toolResult can find name/start time. */
  private recentToolCalls = new Map<
    string,
    { name: string; startedAt: number }
  >();
  /** 可选：要恢复的会话 ID。首次启动时用。 */
  private resumeSessionId: string | undefined;
  /** 可选：新会话的名称。首次启动时用。 */
  private newSessionName: string | undefined;

  constructor(
    private readonly cwd: string,
    private readonly postMessage: (msg: HostToWebviewMessage) => void,
    options?: { resumeSessionId?: string; sessionName?: string },
  ) {
    this.resumeSessionId = options?.resumeSessionId;
    this.newSessionName = options?.sessionName;
  }

  /**
   * Lazily create the runtime. The first call may fail if configuration is
   * missing; the host sends runtime_failed so the webview can show the setup
   * form.
   */
  async ensureStarted(): Promise<void> {
    if (this.runtime) return;
    if (this.starting) return this.starting;

    log("ensureStarted: creating runtime, cwd=", this.cwd, "resume=", this.resumeSessionId);
    this.starting = (async () => {
      try {
        this.runtime = await createRuntime({
          cwd: this.cwd,
          resumeSessionId: this.resumeSessionId,
          sessionName: this.newSessionName,
        });
        this.attachEventListeners(this.runtime);
        log("runtime created, sending runtime_ready");
        this.postMessage({ type: "runtime_ready" });
        this.postMessage({ type: "mode_changed", mode: this.runtime.getPermissionMode() });

        // 读 metadata 拿会话名
        const sessionId = this.runtime.getSessionId();
        let sessionName: string | null = null;
        try {
          const meta = await readSessionMetadata(sessionId, { cwd: this.cwd });
          sessionName = meta?.name ?? null;
        } catch {
          // 读不到就算了，不影响使用
        }

        // 先发 session_switched（webview 会清空旧消息、切换视图），
        // 然后再灌历史消息——这样历史消息不会被清空掉。
        this.postMessage({
          type: "session_switched",
          sessionId,
          name: sessionName,
        });

        // 如果是恢复的会话，把历史消息同步到 webview
        if (this.resumeSessionId) {
          this.syncHistoryToWebview(this.runtime.getMessages());
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        error("runtime creation failed", err);
        this.postMessage({ type: "runtime_failed", error: message });
        throw err;
      } finally {
        this.starting = undefined;
      }
    })();

    return this.starting;
  }

  /**
   * Handle a message from the webview.
   */
  async send(message: WebviewToHostMessage): Promise<void> {
    switch (message.type) {
      case "send_message": {
        log("send_message:", message.text.slice(0, 50));
        await this.ensureStarted();
        if (!this.runtime) {
          this.postMessage({ type: "error", message: "Runtime failed to start." });
          return;
        }
        // Post user message echo BEFORE awaiting the turn, so the UI shows
        // the sent message immediately even if the model call is slow.
        this.postMessage({ type: "user_message", text: message.text });
        try {
          // runtime.sendUserMessage resolves when the turn completes; errors
          // are already emitted via the 'error' event.
          await this.runtime.sendUserMessage(message.text);
          log("send_message completed");
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          error("send_message threw:", err);
          this.postMessage({ type: "error", message: text });
        }
        return;
      }
      case "permission_response": {
        const resolver = this.pendingPermissions.get(message.requestId);
        if (resolver) {
          resolver(message.approved);
          this.pendingPermissions.delete(message.requestId);
        }
        this.postMessage({
          type: "permission_resolved",
          requestId: message.requestId,
          approved: message.approved,
        });
        return;
      }
      case "cancel": {
        // Runtime doesn't yet expose a first-class abort; closing and
        // recreating is too aggressive for MVP. We at least surface this
        // as a no-op; the user can press Escape to stop generation once
        // we add AbortSignal plumbing (see TODO).
        return;
      }
      case "clear": {
        if (this.runtime) {
          this.runtime.clearHistory();
        }
        return;
      }
      case "set_mode": {
        if (this.runtime) {
          this.runtime.setPermissionMode(message.mode, "user_command");
        }
        return;
      }
      case "open_file": {
        // Handled by the provider (it has access to vscode.commands), not here.
        return;
      }
      case "save_config":
        // Handled by the provider before starting the runtime; not needed here.
        return;
    }
  }

  /**
   * 获取当前会话 ID。runtime 未启动时返回空字符串。
   */
  getSessionId(): string {
    return this.runtime?.getSessionId() ?? "";
  }

  /**
   * 把 runtime 中的历史消息同步到 webview。
   *
   * 用于恢复会话后把历史消息推送到前端，让用户看到之前的对话内容。
   * 按 user/assistant 分组，用已有的 user_message / assistant_delta 消息格式发送，
   * 这样 webview 侧的渲染逻辑完全复用，不需要新增消息类型。
   */
  /**
   * 把 runtime 里的历史消息同步到 webview。
   *
   * 按时间线顺序重建：text block → assistant_text，tool_call block → tool 项，
   * 并从后续的 tool_result block 里找到对应结果填充进去。
   */
  private syncHistoryToWebview(messages: LlmMessage[]): void {
    // 第一步：收集所有 tool_result，按 toolCallId 索引
    // tool_result 通常在 user 消息里（harness 把结果回灌成 user message），
    // 但也可能在其他 role 里，所以全部扫一遍。
    const toolResults = new Map<string, { content: string; isError: boolean }>();
    for (const msg of messages) {
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          toolResults.set(block.toolCallId, {
            content: block.content,
            isError: block.isError === true,
          });
        }
      }
    }

    // 第二步：按顺序生成 timeline
    for (const msg of messages) {
      if (msg.role === "user") {
        const text = this.extractText(msg);
        if (text) {
          this.postMessage({ type: "user_message", text });
        }
      } else if (msg.role === "assistant") {
        // 遍历 content blocks，按顺序输出
        let pendingText = "";
        const flushText = () => {
          if (pendingText) {
            this.postMessage({ type: "assistant_delta", text: pendingText });
            this.postMessage({ type: "assistant_done" });
            pendingText = "";
          }
        };

        for (const block of msg.content) {
          if (block.type === "text") {
            pendingText += block.text;
          } else if (block.type === "tool_call") {
            // 遇到 tool call → 先 flush 当前累积的文本
            flushText();
            // 然后发 tool 项（直接发 finished 状态，因为是历史消息）
            const result = toolResults.get(block.id);
            this.postMessage({
              type: "tool_started",
              toolCallId: block.id,
              name: block.name,
              input: block.input,
            });
            this.postMessage({
              type: "tool_finished",
              toolCallId: block.id,
              name: block.name,
              content: result?.content ?? "",
              isError: result?.isError ?? false,
              durationMs: 0,
            });
          }
        }
        flushText();
      }
      // tool 角色的消息已经在上面被当作结果索引了，这里不单独渲染
    }
  }

  /** 从 LlmMessage 里提取纯文本内容。 */
  private extractText(msg: LlmMessage): string {
    const blocks = msg.content;
    return blocks
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
  }

  dispose(): void {
    for (const resolver of this.pendingPermissions.values()) {
      resolver(false);
    }
    this.pendingPermissions.clear();
    void this.runtime?.close();
    this.runtime = undefined;
  }

  private attachEventListeners(runtime: AgentRuntime): void {
    runtime.events.on("textDelta", (text) => {
      log("textDelta", text.length, "chars");
      this.postMessage({ type: "assistant_delta", text });
    });

    runtime.events.on("toolCall", (call: LlmToolCallContent) => {
      this.recentToolCalls.set(call.id, {
        name: call.name,
        startedAt: Date.now(),
      });
      this.postMessage({
        type: "tool_started",
        toolCallId: call.id,
        name: call.name,
        input: call.input,
      });
    });

    runtime.events.on("toolResult", (result: LlmToolResultContent) => {
      const content =
        typeof result.content === "string"
          ? result.content
          : JSON.stringify(result.content);
      // toolResult doesn't carry name/duration — look up the preceding
      // toolCall by id. Tool results from this runtime always follow a
      // toolCall with matching id, so we remember recent calls.
      const call = this.recentToolCalls.get(result.toolCallId);
      const name = call?.name ?? "tool";
      const startedAt = call?.startedAt ?? 0;
      const durationMs = startedAt ? Date.now() - startedAt : 0;
      this.recentToolCalls.delete(result.toolCallId);
      this.postMessage({
        type: "tool_finished",
        toolCallId: result.toolCallId,
        name,
        isError: Boolean(result.isError),
        content,
        durationMs,
      });
    });

    runtime.events.on("todoUpdated", (items) => {
      this.postMessage({ type: "todo_updated", items });
    });

    runtime.events.on("usage", (usage) => {
      this.postMessage({ type: "usage", usage });
    });

    runtime.events.on("turnComplete", (result) => {
      this.postMessage({
        type: "turn_complete",
        turnCount: result.turnCount,
        stopReason: result.stopReason,
      });
      this.postMessage({ type: "assistant_done" });
      this.postMessage({ type: "status", status: "idle" });
    });

    runtime.events.on("error", (message: string) => {
      error("runtime error event:", message);
      this.postMessage({ type: "error", message });
      this.postMessage({ type: "status", status: "error" });
    });

    runtime.events.on("permissionRequested", (request, response) => {
      const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      this.pendingPermissions.set(requestId, (approved: boolean) => {
        if (approved) response.approve();
        else response.deny();
      });
      this.postMessage({
        type: "permission_requested",
        requestId,
        prompt: request,
      });
      this.postMessage({ type: "status", status: "waiting_permission" });
    });

    runtime.events.on("modeChanged", (mode) => {
      this.postMessage({ type: "mode_changed", mode });
    });

    // Reflect initial state
    this.postMessage({ type: "status", status: "idle" });
  }
}
