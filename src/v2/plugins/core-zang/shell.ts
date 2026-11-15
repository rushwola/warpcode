/**
 * shell 脏腑：基于 ShellProvider 七原语新写的薄 exec。
 *
 * 为什么不直接复用 v1：ShellProvider 接口本身没有 exec（只有 shellPath/getSpawnArgs/
 * buildChildEnv/terminateProcessTree 等原语），真正的 spawn 逻辑在 src/tools/bash.ts 的
 * 私有 runBashCommand 里，且与 ToolContext/风险等级/ToolResult 强耦合、无法 import。
 * 这里照搬它的进程编排模式（detached 进程组、超时树杀、64KB 截断、close/error 双事件
 * settled 守卫、abort 复用同一条终止路径），但剥掉工具层耦合，返回中立的 ShellExecResult。
 *
 * 行为 oracle 是 src/tools/bash.ts 与 src/tools/limits.ts；常量在本文件重复定义并注释出处，
 * 因为 tools/ 不在 v2 白名单内（刻意不开放工具耦合层）。
 */
import { spawn } from "node:child_process";

import { getShellProvider } from "../../../shell/shell-provider-factory.js";
import type { ShellProvider } from "../../../shell/shell-provider.js";
import type { ServiceFactory } from "../../kernel/index.js";
import type { WorkspaceZang } from "./workspace.js";

// 对齐 src/tools/limits.ts 的 bash 边界（tools/ 不在白名单，故在此重复并标注出处）。
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

export interface ShellExecOptions {
  timeoutMs?: number;
  /** 工作目录；缺省用 workspace 根。 */
  cwd?: string;
  /** 中断信号；abort 时终止进程树并以 cancelled 收口。 */
  signal?: AbortSignal;
}

export interface ShellExecResult {
  /** 进程退出码；被信号终止或 spawn 失败时为 null。 */
  exitCode: number | null;
  /** 导致终止的信号（若有）。 */
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** 是否因超时被 harness 主动终止。 */
  timedOut: boolean;
  /** 是否因 abort 信号被终止（cancelled 不视作命令错误）。 */
  cancelled: boolean;
  /** spawn 阶段失败信息（命令压根没启动）；正常执行时为 undefined。 */
  spawnError?: string;
}

export interface ShellZang {
  exec(command: string, opts?: ShellExecOptions): Promise<ShellExecResult>;
}

export interface ShellZangOptions {
  /** 测试注入的假 ShellProvider；生产路径用 getShellProvider() 探测。 */
  provider?: ShellProvider;
}

/** 归一化超时：缺省默认值，非法值抛错，超上限夹紧（语义同 bash.ts normalizeTimeout）。 */
function normalizeTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("shell exec timeoutMs 必须是正的有限数值");
  }
  return Math.min(timeoutMs, MAX_TIMEOUT_MS);
}

/** 单流输出收集器：达字节上限后只统计不保留，截断时给出标记（语义同 createStreamCollector）。 */
function createCollector() {
  const chunks: Buffer[] = [];
  let keptBytes = 0;
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk: Buffer): void {
      totalBytes += chunk.length;
      if (truncated) return;
      const remaining = MAX_OUTPUT_BYTES - keptBytes;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        keptBytes += chunk.length;
        return;
      }
      if (remaining > 0) {
        // 按字节切可能切断多字节 UTF-8 字符，toString 会渲染成替换字符，v1 同样接受此简化。
        chunks.push(chunk.subarray(0, remaining));
        keptBytes += remaining;
      }
      truncated = true;
    },
    collect(): string {
      const text = Buffer.concat(chunks).toString("utf8");
      return truncated ? `${text}\n...[输出超过 ${MAX_OUTPUT_BYTES} 字节，已截断]` : text;
    },
  };
}

export function createShellZang(options: ShellZangOptions = {}): ServiceFactory<ShellZang> {
  return (c) => {
    const workspace = c.zang.workspace as WorkspaceZang;
    // 生产路径在工厂构造期探测一次 shell（模块级单例缓存）；测试直接注入假 provider。
    const provider = options.provider ?? getShellProvider();
    /** 仍在运行的子进程 pid，dispose 时统一终止，防进程树泄漏。 */
    const activePids = new Set<number>();

    return {
      // 声明返回 Promise 的 API 不做同步抛错：参数非法也经 rejection 通道，
      // 调用方只需要 try/catch（或 .catch）一条错误路径，不必区分两种 throw 时机。
      async exec(command, execOptions = {}): Promise<ShellExecResult> {
        const timeoutMs = normalizeTimeout(execOptions.timeoutMs);
        const cwd = execOptions.cwd ?? workspace.root;

        return new Promise<ShellExecResult>((resolve) => {
          const child = spawn(provider.shellPath, provider.getSpawnArgs(command), {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
            detached: true, // 独立进程组，terminateProcessTree 才能连同子孙一起杀。
            env: provider.buildChildEnv(process.env),
          });

          const stdout = createCollector();
          const stderr = createCollector();
          let timedOut = false;
          let cancelled = false;
          let settled = false; // "error" 与 "close" 可能先后到达，守卫只 settle 一次。

          if (child.pid !== undefined) activePids.add(child.pid);

          const timer = setTimeout(() => {
            timedOut = true;
            if (child.pid !== undefined) provider.terminateProcessTree(child.pid, "SIGTERM");
          }, timeoutMs);

          // abort 复用与超时完全相同的进程树终止路径，只是标记位不同。
          const onAbort = () => {
            cancelled = true;
            if (child.pid !== undefined) provider.terminateProcessTree(child.pid, "SIGTERM");
          };
          const signal = execOptions.signal;
          if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }
          const cleanupSignal = () => signal?.removeEventListener("abort", onAbort);

          child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
          child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

          // 非零退出不 reject（支撑 verify loop）；只有 spawn 启动失败才填 spawnError。
          child.on("error", (error: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupSignal();
            if (child.pid !== undefined) activePids.delete(child.pid);
            resolve({
              exitCode: null,
              signal: null,
              stdout: stdout.collect(),
              stderr: stderr.collect(),
              timedOut: false,
              cancelled: false,
              spawnError: error.message,
            });
          });

          // 用 close 而非 exit：保证 stdout/stderr 的 data 都收完再 collect。
          child.on("close", (code, closeSignal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupSignal();
            if (child.pid !== undefined) activePids.delete(child.pid);
            resolve({
              exitCode: code,
              signal: closeSignal,
              stdout: stdout.collect(),
              stderr: stderr.collect(),
              timedOut,
              cancelled,
            });
          });
        });
      },
      // 具体实现生命周期钩子：插件卸载时杀掉所有残留进程树。
      dispose() {
        for (const pid of activePids) {
          try {
            provider.terminateProcessTree(pid, "SIGTERM");
          } catch {
            // 进程可能已自然退出；dispose 尽力清理，不让单个失败阻断卸载。
          }
        }
        activePids.clear();
      },
    };
  };
}
