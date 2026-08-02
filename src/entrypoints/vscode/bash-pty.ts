/**
 * BashPseudoTerminal — runs bash commands inside a VSCode Pseudoterminal so
 * the user can watch execution live in the Terminal panel.
 *
 * Design:
 *   - One Pseudoterminal is created per workspace (reused across commands).
 *   - The VSCode extension registers it via vscode.window.createTerminal.
 *   - exec() runs a child process via the existing ShellProvider, tees
 *     stdout/stderr to the PseudoTerminal (visible in the panel) and
 *     captures it for the agent.
 *   - While the agent doesn't need interactive input, we forward anything
 *     the user types to the child's stdin.
 *
 * The bash tool itself (src/tools/bash.ts) remains unchanged — it calls
 * getShellProvider() which we override via setShellProvider() with a
 * wrapper that tees output into this terminal.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as vscode from "vscode";
import { getShellProvider, setShellProvider } from "../../shell/shell-provider-factory.js";
import type { ShellProvider } from "../../shell/shell-provider.js";

type ExecResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  timedOut: boolean;
};

export class BashPseudoTerminal implements vscode.Pseudoterminal {
  private writeEmitter = new vscode.EventEmitter<string>();
  private closeEmitter = new vscode.EventEmitter<number | void>();
  private nameEmitter = new vscode.EventEmitter<string>();

  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;
  readonly onDidChangeName = this.nameEmitter.event;

  private current: ChildProcess | undefined;
  private buffers: { resolve: (r: ExecResult) => void; reject: (e: unknown) => void } | undefined;
  private output = "";
  private timeout: NodeJS.Timeout | undefined;
  private underlying: ShellProvider;

  constructor(private readonly cwd: string) {
    // Wrap whatever shell provider the factory would have returned so we
    // can tee output. The wrapper delegates everything to the real one.
    this.underlying = getShellProvider();
    const tee: ShellProvider = {
      type: this.underlying.type,
      shellPath: this.underlying.shellPath,
      getSpawnArgs: (cmd: string) => this.underlying.getSpawnArgs(cmd),
      buildChildEnv: (base: NodeJS.ProcessEnv) => this.underlying.buildChildEnv(base),
      terminateProcessTree: (pid: number, signal: NodeJS.Signals) => this.underlying.terminateProcessTree(pid, signal),
      toShellPath: (p: string) => this.underlying.toShellPath(p),
      toHostPath: (p: string) => this.underlying.toHostPath(p),
    };
    setShellProvider(tee);
  }

  open(): void {
    this.writeEmitter.fire(`\x1b[2mWarpcode bash terminal — cwd: ${this.cwd}\x1b[0m\r\n`);
  }

  close(): void {
    this.killCurrent();
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
    this.nameEmitter.dispose();
  }

  handleInput(data: string): void {
    // Forward user typing to the running child (rare for agent-driven commands).
    if (this.current?.stdin?.writable) {
      this.current.stdin.write(data);
    }
  }

  /**
   * Run a command. Output is written to the terminal and captured; resolves
   * on process exit. Signals abort via the provided AbortSignal.
   */
  exec(command: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    if (this.current) {
      return Promise.reject(new Error("Another command is already running"));
    }
    const shell = this.underlying;
    const child = spawn(shell.shellPath, shell.getSpawnArgs(command), {
      cwd: this.cwd,
      env: shell.buildChildEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.current = child;
    this.output = "";

    this.writeEmitter.fire(`\r\n\x1b[1;36m$ ${command}\x1b[0m\r\n`);

    const append = (chunk: Buffer | string) => {
      const s = chunk.toString();
      this.output += s;
      // PseudoTerminal uses \r\n line endings
      this.writeEmitter.fire(s.replace(/\r?\n/g, "\r\n"));
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    let timedOut = false;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      this.timeout = setTimeout(() => {
        timedOut = true;
        this.killCurrent();
      }, opts.timeoutMs);
    }

    if (opts.signal) {
      opts.signal.addEventListener("abort", () => this.killCurrent(), { once: true });
    }

    return new Promise<ExecResult>((resolve, reject) => {
      this.buffers = { resolve, reject };
      child.on("error", (err) => {
        this.finish();
        reject(err);
      });
      child.on("close", (code, signal) => {
        if (this.timeout) clearTimeout(this.timeout);
        this.writeEmitter.fire(`\r\n\x1b[2m[exit ${code ?? signal}]\x1b[0m\r\n`);
        this.finish();
        resolve({
          exitCode: code,
          signal,
          output: this.output,
          timedOut,
        });
      });
    });
  }

  private killCurrent(): void {
    if (!this.current) return;
    const child = this.current;
    try {
      this.underlying.terminateProcessTree(child.pid!, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }

  private finish(): void {
    this.current = undefined;
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = undefined;
    }
  }
}
