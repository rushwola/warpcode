import { spawn } from "node:child_process";

import { getShellProvider } from "../shell/shell-provider-factory.js";
import { redactSecrets } from "../tools/secret-redaction.js";
import type { HookRegistry } from "./registry.js";
import type {
  CallbackHook,
  CommandHookConfig,
  HookBatchResult,
  HookEvent,
  HookExecutionLog,
  HookExecutionMode,
  HookExecutionResult,
  RegisteredHook,
} from "./types.js";

const DEFAULT_HOOK_TIMEOUT_MS = 5_000;
const MAX_HOOK_TIMEOUT_MS = 60_000;
const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const MAX_HOOK_STDIN_BYTES = 1024 * 1024;
const LOG_PREVIEW_CHARS = 500;

/**
 * Hook 命令执行器。
 *
 * 命令通过项目已有 ShellProvider 运行，复用显式 shell、环境白名单和进程树终止能力。
 * Executor 不持有 session：调用方取得 logs 后再通过 RunningSession 持久化。
 */
export class HookExecutor {
  private executing = false;

  constructor(
    private readonly registry: HookRegistry,
    private readonly cwd: string,
  ) {}

  async execute(
    event: HookEvent,
    context: Record<string, unknown>,
    options: {
      mode: HookExecutionMode;
      matcher?: string;
      /** false 时跳过来自 hooks.json 的命令，但仍执行进程内注册的 callback。 */
      includeProjectHooks?: boolean;
      /** v0.19：turn 中断信号；abort 时 kill 正在运行的 command hook 进程树。 */
      signal?: AbortSignal;
    },
  ): Promise<HookBatchResult> {
    /** 同一 executor 内不允许 callback Hook 递归触发第二轮 Hook。 */
    if (this.executing) {
      return {
        rejected: false,
        results: [],
        logs: [],
        executedCount: 0,
      };
    }

    this.executing = true;
    try {
      const results: HookExecutionResult[] = [];
      const logs: HookExecutionLog[] = [];

      const matchedHooks = this.registry
        .match(event, options.matcher)
        .filter((registered) => options.includeProjectHooks !== false || registered.source !== "project");

      for (const registered of matchedHooks) {
        const execution = registered.hook.type === "command"
          ? await this.runCommand(registered, event, context, options.mode, options.signal)
          : await this.runCallback(registered.hook, registered.match, event, context, options.mode);

        results.push(execution.result);
        logs.push(execution.log);

        if (options.mode === "rejecting" && execution.result.rejected) {
          return {
            rejected: true,
            reason: execution.result.error ?? "Hook rejected the current action.",
            results,
            logs,
            executedCount: results.length,
          };
        }
      }

      return {
        rejected: false,
        results,
        logs,
        executedCount: results.length,
      };
    } finally {
      this.executing = false;
    }
  }

  private async runCommand(
    registered: RegisteredHook,
    event: HookEvent,
    context: Record<string, unknown>,
    mode: HookExecutionMode,
    signal?: AbortSignal,
  ): Promise<{ result: HookExecutionResult; log: HookExecutionLog }> {
    const hook = registered.hook as CommandHookConfig;
    const startedAt = new Date();
    const startTime = Date.now();
    const hookId = createHookId();
    const shell = getShellProvider();
    const configuredTimeout = hook.timeout ?? DEFAULT_HOOK_TIMEOUT_MS;
    const timeoutMs = Math.min(configuredTimeout, MAX_HOOK_TIMEOUT_MS);
    const stdinJson = serializeHookInput(event, context);

    let stdout = "";
    let stderr = "";
    let exitCode: number | undefined;
    let timedOut = false;
    let executionError: string | undefined;

    try {
      const child = spawn(shell.shellPath, shell.getSpawnArgs(hook.command), {
        cwd: this.cwd,
        env: shell.buildChildEnv(process.env),
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      const stdoutCollector = createBoundedCollector();
      const stderrCollector = createBoundedCollector();
      child.stdout?.on("data", stdoutCollector.add);
      child.stderr?.on("data", stderrCollector.add);
      // 进程可能在 stdin 写入前就退出（例如 `exit 1`）；忽略 EPIPE，由 child 的
      // error/close 事件统一决定 Hook 结果，避免可写流产生未处理错误。
      child.stdin?.on("error", () => {});
      child.stdin?.end(stdinJson);

      // v0.19：turn 中断时 kill 正在运行的 hook 命令进程树（与超时同路径）。
      // hook 可能在模型流/工具执行前（rejecting 类）跑外部命令；中断要尽早终止它。
      const onAbort = () => {
        if (child.pid !== undefined) shell.terminateProcessTree(child.pid, "SIGTERM");
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      const outcome = await waitForChild(child, timeoutMs, (pid) => {
        timedOut = true;
        shell.terminateProcessTree(pid, "SIGTERM");
      });

      if (signal) signal.removeEventListener("abort", onAbort);

      stdout = stdoutCollector.text();
      stderr = stderrCollector.text();
      exitCode = outcome.exitCode;
      executionError = outcome.error;
    } catch (error) {
      executionError = error instanceof Error ? error.message : String(error);
    }

    const durationMs = Date.now() - startTime;
    const safeCommand = redactSecrets(hook.command).text;
    const safeStdout = redactSecrets(stdout).text;
    const safeStderr = redactSecrets(stderr).text;
    const failed = timedOut || executionError !== undefined || exitCode !== 0;
    const rejected = mode === "rejecting" && failed;
    const error = timedOut
      ? `Hook timed out after ${timeoutMs}ms.`
      : executionError
        ? `Hook process failed: ${executionError}`
        : exitCode !== 0
          ? safeStderr.trim() || `Hook exited with code ${String(exitCode)}.`
          : undefined;

    const result: HookExecutionResult = {
      event,
      hookName: safeCommand,
      durationMs,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(error !== undefined ? { error } : {}),
      rejected,
    };

    const log: HookExecutionLog = {
      hookId,
      hookEvent: event,
      hookName: safeCommand,
      command: safeCommand,
      ...(registered.match !== undefined ? { matcher: registered.match } : {}),
      startedAt: startedAt.toISOString(),
      durationMs,
      outcome: timedOut
        ? "timeout"
        : rejected
          ? "rejected"
          : failed
            ? "failed"
            : "success",
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(safeStdout ? { stdoutPreview: safeStdout.slice(0, LOG_PREVIEW_CHARS) } : {}),
      ...(safeStderr ? { stderrPreview: safeStderr.slice(0, LOG_PREVIEW_CHARS) } : {}),
    };

    return { result, log };
  }

  private async runCallback(
    hook: CallbackHook,
    matcher: string | undefined,
    event: HookEvent,
    context: Record<string, unknown>,
    mode: HookExecutionMode,
  ): Promise<{ result: HookExecutionResult; log: HookExecutionLog }> {
    const startedAt = new Date();
    const startTime = Date.now();
    let requestedRejection = false;
    let reason: string | undefined;
    let timedOut = false;

    const timeoutMs = Math.min(hook.timeout ?? DEFAULT_HOOK_TIMEOUT_MS, MAX_HOOK_TIMEOUT_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        hook.callback({ hookEvent: event, ...context }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`Callback Hook timed out after ${timeoutMs}ms.`));
          }, timeoutMs);
        }),
      ]);
      requestedRejection = response.rejected;
      reason = response.reason;
    } catch (error) {
      requestedRejection = true;
      reason = error instanceof Error ? error.message : String(error);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const durationMs = Date.now() - startTime;
    const rejected = mode === "rejecting" && requestedRejection;
    const error = requestedRejection ? reason ?? "Callback Hook failed." : undefined;
    const result: HookExecutionResult = {
      event,
      hookName: hook.name,
      durationMs,
      ...(error !== undefined ? { error } : {}),
      rejected,
    };
    const log: HookExecutionLog = {
      hookId: createHookId(),
      hookEvent: event,
      hookName: hook.name,
      ...(matcher !== undefined ? { matcher } : {}),
      startedAt: startedAt.toISOString(),
      durationMs,
      outcome: timedOut ? "timeout" : rejected ? "rejected" : requestedRejection ? "failed" : "success",
      ...(error !== undefined ? { stderrPreview: redactSecrets(error).text.slice(0, LOG_PREVIEW_CHARS) } : {}),
    };
    return { result, log };
  }
}

/** stdin 超限时只保留公共定位字段，避免大工具输入撑爆 Hook 子进程。 */
function serializeHookInput(event: HookEvent, context: Record<string, unknown>): string {
  const full = JSON.stringify({ hookEvent: event, ...context });
  if (Buffer.byteLength(full, "utf8") <= MAX_HOOK_STDIN_BYTES) return full;

  return JSON.stringify({
    hookEvent: event,
    sessionId: context.sessionId,
    cwd: context.cwd,
    timestamp: context.timestamp,
    _truncated: true,
  });
}

function createBoundedCollector(): {
  add(chunk: Buffer | string): void;
  text(): string;
} {
  const chunks: Buffer[] = [];
  let bytes = 0;
  return {
    add(chunk) {
      if (bytes >= MAX_HOOK_OUTPUT_BYTES) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_HOOK_OUTPUT_BYTES - bytes;
      chunks.push(buffer.subarray(0, remaining));
      bytes += Math.min(buffer.length, remaining);
    },
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

function waitForChild(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
  onTimeout: (pid: number) => void,
): Promise<{ exitCode?: number; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: { exitCode?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (typeof child.pid === "number") {
        onTimeout(child.pid);
        finish({ error: "Hook process timed out." });
      } else {
        finish({ error: "Hook process did not expose a pid before timeout." });
      }
    }, timeoutMs);

    child.once("error", (error) => finish({ error: error.message }));
    child.once("close", (code) => finish(code === null ? {} : { exitCode: code }));
  });
}

function createHookId(): string {
  return `hook-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
