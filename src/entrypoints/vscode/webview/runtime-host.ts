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
} from "../../../runtime/types.js";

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
  /** Webview 加载时由 host 下发一次，携带版本号等元信息。 */
  | { type: "initial_state"; version: string };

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
  | { type: "save_config"; model: string; baseUrl: string; apiKey: string; provider: string };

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

  constructor(
    private readonly cwd: string,
    private readonly postMessage: (msg: HostToWebviewMessage) => void,
  ) {}

  /**
   * Lazily create the runtime. The first call may fail if configuration is
   * missing; the host sends runtime_failed so the webview can show the setup
   * form.
   */
  async ensureStarted(): Promise<void> {
    if (this.runtime) return;
    if (this.starting) return this.starting;

    log("ensureStarted: creating runtime, cwd=", this.cwd);
    this.starting = (async () => {
      try {
        this.runtime = await createRuntime({ cwd: this.cwd });
        this.attachEventListeners(this.runtime);
        log("runtime created, sending runtime_ready");
        this.postMessage({ type: "runtime_ready" });
        this.postMessage({ type: "mode_changed", mode: this.runtime.getPermissionMode() });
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
