/**
 * stdio MCP transport：spawn 本地子进程，newline-delimited JSON over stdin/stdout。
 *
 * 安全/鲁棒性要点（spec §6.3）：
 * - `shell: false` 直接 spawn，不经 shell 解释，避免命令注入（参数原样传递）；
 * - 环境最小化：基线只透传 PATH/HOME/TMPDIR/LANG/LC_ALL 等运行必需变量，再叠加
 *   server 显式声明的 env；不继承整个 process.env，防止 WARPCODE_API_KEY 等泄漏；
 * - stderr 不参与协议，收进 8KB ring buffer，仅用于关闭/错误时的诊断，绝不回灌模型
 *   （防 prompt injection：server 无法通过 stderr 向上下文注入文字）；
 * - 关闭走 detached 进程组 SIGTERM → 2s 宽限 → SIGKILL，连带清理子进程（npx 派生出的
 *   真实 server 不会变成孤儿）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { WarpcodeError } from "../../utils/errors.js";
import type { JsonRpcMessage } from "../json-rpc.js";
import type { Transport, TransportCloseReason, TransportEvents } from "./types.js";

/** stderr ring buffer 容量。 */
const STDERR_CAPACITY = 8 * 1024;
/** SIGTERM 后等待优雅退出的宽限。 */
const CLOSE_GRACE_MS = 2000;

/** 透传给 MCP 子进程的最小基线环境（server 声明的 env 叠加其上）。 */
const STDIO_BASE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ"];

export type StdioTransportOptions = {
  command: string;
  args: string[];
  /** server 显式声明的环境变量（已完成插值）。 */
  env: Record<string, string>;
  cwd: string;
};

export class StdioTransport implements Transport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private events: TransportEvents | null = null;
  private stderrTail = "";
  private stdoutBuffer = "";
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(private readonly options: StdioTransportOptions) {}

  async start(signal?: AbortSignal): Promise<void> {
    if (this.child) return;

    const childEnv: NodeJS.ProcessEnv = {};
    for (const key of STDIO_BASE_ENV) {
      if (process.env[key] !== undefined) childEnv[key] = process.env[key];
    }
    // server 声明的 env 覆盖基线（白名单语义：用户写了才传）。
    Object.assign(childEnv, this.options.env);

    // detached:true 让子进程自成进程组，关闭时可用负 PID 整组清理。
    this.child = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: childEnv,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    signal?.addEventListener("abort", () => {
      void this.close();
    }, { once: true });

    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");

    this.child.stdout.on("data", (chunk: string) => this.onStdoutChunk(chunk));
    this.child.stderr.on("data", (chunk: string) => this.appendStderr(chunk));

    this.child.on("error", (error) => {
      this.events?.onError(error);
    });

    this.child.on("exit", (code, signal) => {
      if (!this.closed) {
        this.closed = true;
        const reason: TransportCloseReason = {
          code: code ?? undefined,
          reason: signal ? `terminated by signal ${signal}` : `exited with code ${code ?? "unknown"}`,
          stderrTail: this.stderrTail,
        };
        this.events?.onClose(reason);
      }
    });
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!this.child || this.child.stdin.destroyed) {
      throw new WarpcodeError("Cannot send MCP message: stdio transport is not open.");
    }
    // newline-delimited JSON：每条消息一行，以 \n 帧化。
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  on(events: TransportEvents): void {
    this.events = events;
  }

  async close(): Promise<void> {
    if (!this.child || this.closed) {
      this.closed = true;
      return;
    }
    if (this.closePromise) return this.closePromise;

    this.closePromise = this.terminateWithGrace();
    return this.closePromise;
  }

  /** SIGTERM 整组 → 宽限 → SIGKILL。 */
  private terminateWithGrace(): Promise<void> {
    return new Promise((resolve) => {
      const child = this.child!;
      const pid = child.pid;
      if (pid === undefined) {
        child.kill();
        resolve();
        return;
      }

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      child.once("exit", finish);
      killProcessTree(pid, "SIGTERM");

      setTimeout(() => {
        if (!settled) {
          killProcessTree(pid, "SIGKILL");
          // 再给一点时间回收，避免句柄泄漏。
          setTimeout(finish, 200);
        }
      }, CLOSE_GRACE_MS).unref?.();
    });
  }

  private onStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex: number;
    // 一行一条 JSON 消息；服务端可能一次吐出多行，循环切分。
    while ((newlineIndex = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (!line) continue;
      this.dispatchLine(line);
    }
  }

  private dispatchLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch (error) {
      // 一条坏帧不应炸掉整个连接；记录为错误，继续读后续行。
      this.events?.onError(new WarpcodeError(
        `MCP server sent invalid JSON: ${(error as Error).message}`,
      ));
      return;
    }
    this.events?.onMessage(message as JsonRpcMessage);
  }

  private appendStderr(chunk: string): void {
    this.stderrTail += chunk;
    if (this.stderrTail.length > STDERR_CAPACITY) {
      this.stderrTail = this.stderrTail.slice(-STDERR_CAPACITY);
    }
  }
}

/**
 * 杀掉整个进程组。POSIX 下用负 PID（detached 子进程是组长）；失败回退到杀单进程。
 * Windows 下 taskkill 整树。
 */
function killProcessTree(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    } catch {
      /* best effort */
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // 进程已退出，忽略。
    }
  }
}
