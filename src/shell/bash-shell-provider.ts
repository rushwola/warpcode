
import type { ShellProvider } from "./shell-provider.js";
import { killWindowsProcessTree } from "./win-process-tree.js";

/**
 * bash 子进程的环境变量白名单。
 *
 * 默认只把这些运行必需的变量透传给命令，避免命令读到 AGENT_LOOM_API_KEY 等 secret
 * 并通过输出 / 网络泄漏。白名单从严，按需扩展。
 */
export const BASH_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TZ",
  // v0.10 Git Workflow：gh CLI 认证所需
  "GH_TOKEN",
  "GITHUB_TOKEN",
];

/**
 * POSIX bash / zsh / sh 的 ShellProvider 实现。
 *
 * 用显式 `shellPath -c command` 执行；路径转换是 identity（POSIX 路径直接传给 shell）。
 * Windows Git Bash 有独立实现（GitBashShellProvider），因为需要做路径转换。
 */
export class BashShellProvider implements ShellProvider {
  readonly type = "bash" as const;

  constructor(readonly shellPath: string) {}

  getSpawnArgs(command: string): string[] {
    return ["-c", command];
  }

  buildChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return filterEnv(baseEnv, BASH_ENV_ALLOWLIST);
  }

  toShellPath(hostPath: string): string {
    return hostPath;
  }

  toHostPath(shellPath: string): string {
    return shellPath;
  }

  terminateProcessTree(pid: number, signal: NodeJS.Signals): void {
    if (process.platform === "win32") {
      killWindowsProcessTree(pid);
      return;
    }

    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // 进程已不存在，忽略
      }
    }
  }
}

/** 按白名单过滤环境变量。多个 provider 共用。 */
export function filterEnv(
  baseEnv: NodeJS.ProcessEnv,
  allowList: readonly string[],
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of allowList) {
    const value = baseEnv[key];
    if (value !== undefined) {
      childEnv[key] = value;
    }
  }
  return childEnv;
}
