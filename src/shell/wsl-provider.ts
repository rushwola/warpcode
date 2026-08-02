/**
 * Windows Subsystem for Linux (WSL2) shell provider。
 *
 * 通过 `wsl.exe -- bash -c "<command>"` 把命令交给默认 WSL 发行版里的 bash 执行。
 * 路径需要从 `C:\...` 转成 `/mnt/c/...`。
 *
 * WSL 自己有完整的 Linux 进程模型，但因为 wsl.exe 是 Windows 进程，杀掉顶层
 * wsl.exe 不一定能杀掉发行版里的进程树。v0.17 用两种兜底：
 *   1. 先 `wsl.exe bash -c "kill -TERM -<pid>"`（需要 wsl 内进程是进程组 leader）
 *   2. 再 Windows 侧 taskkill 整棵树
 * 真正的发行版级清理（`wsl --terminate <distro>`）太重，会杀掉用户所有 WSL 会话，不做。
 */

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { delimiter } from "node:path";

import { BASH_ENV_ALLOWLIST, filterEnv } from "./bash-shell-provider.js";
import { fromWslPath, toWslPath } from "./path-convert.js";
import type { ShellProvider } from "./shell-provider.js";
import { killWindowsProcessTree } from "./win-process-tree.js";

function isExecutable(candidate: string): boolean {
  try {
    if (!existsSync(candidate)) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 探测 wsl.exe。
 *
 * 通常在 C:\Windows\System32\wsl.exe，该路径一定在 PATH 中；我们仍显式检查固定位置，
 * 避免某些环境（最小化 shell）PATH 不包含 System32。
 */
export function detectWslPath(): string | null {
  if (isExecutable("C:\\Windows\\System32\\wsl.exe")) {
    return "C:\\Windows\\System32\\wsl.exe";
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = `${dir}\\wsl.exe`;
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export class WslShellProvider implements ShellProvider {
  readonly type = "wsl" as const;

  constructor(readonly shellPath: string) {}

  getSpawnArgs(command: string): string[] {
    // `--` 之后的参数直接交给默认发行版；不设 -d <distro>，使用用户默认发行版。
    return ["--", "bash", "-c", command];
  }

  buildChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const childEnv = filterEnv(baseEnv, BASH_ENV_ALLOWLIST);
    // WSLENV 是 WSL 用来桥接 Win32/WSL 环境变量的特殊变量；保留用户已有设置。
    if (baseEnv.WSLENV) childEnv.WSLENV = baseEnv.WSLENV;
    return childEnv;
  }

  toShellPath(hostPath: string): string {
    return toWslPath(hostPath);
  }

  toHostPath(shellPath: string): string {
    return fromWslPath(shellPath);
  }

  terminateProcessTree(pid: number, _signal: NodeJS.Signals): void {
    // 先在 WSL 内按进程组发信号（wsl.exe 派生出的 bash 通常是组 leader）
    try {
      spawnSync(
        this.shellPath,
        ["--", "bash", "-c", `kill -TERM -${pid} 2>/dev/null || true`],
        { stdio: "ignore", windowsHide: true, timeout: 2000 },
      );
    } catch {
      // ignore
    }
    // 再让 Windows 侧清理 wsl.exe 进程树
    killWindowsProcessTree(pid);
  }
}
