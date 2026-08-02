/**
 * PowerShell provider（实验性）。
 *
 * 支持通过 `pwsh.exe`（PowerShell 7+）或 `powershell.exe`（Windows PowerShell 5.1）执行命令。
 *
 * ⚠️ 实验性：v0.17 只保证能启动、能跑简单命令、能正确清理进程树。
 * bash 风格语法（`&&`、`;`、`$VAR`、`|` 中的 grep/awk 等）在 PowerShell 中语义不同，
 * 模型如果仍按 bash 习惯生成命令会失败。v0.17 的策略是：启动时打印一次警告，
 * 并建议 Windows 用户优先装 Git Bash 或 WSL。
 *
 * 为什么还要做这个 provider：给"只有纯 Windows、什么额外环境都没装"的用户一个能启动的兜底，
 * 至少 `node -v`、`npm test` 这类简单命令能跑。
 */

import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { delimiter } from "node:path";

import { BASH_ENV_ALLOWLIST, filterEnv } from "./bash-shell-provider.js";
import type { ShellProvider } from "./shell-provider.js";
import { killWindowsProcessTree } from "./win-process-tree.js";

const POWERSHELL_CANDIDATES = [
  // PowerShell 7 优先
  "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  // Windows PowerShell 5.1
  "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
];

function isExecutable(candidate: string): boolean {
  try {
    if (!existsSync(candidate)) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectPowerShellPath(): string | null {
  for (const candidate of POWERSHELL_CANDIDATES) {
    if (isExecutable(candidate)) return candidate;
  }
  // Fallback：PATH 查找 pwsh.exe / powershell.exe
  for (const name of ["pwsh.exe", "powershell.exe"]) {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir) continue;
      const candidate = `${dir}\\${name}`;
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

export class PowerShellProvider implements ShellProvider {
  readonly type = "powershell" as const;
  readonly experimental = true as const;

  constructor(readonly shellPath: string) {}

  getSpawnArgs(command: string): string[] {
    // -NoProfile  不加载用户 profile（避免启动慢/副作用）
    // -NoLogo     不打印版权横幅
    // -Command    后面的字符串作为命令执行
    return ["-NoProfile", "-NoLogo", "-Command", command];
  }

  buildChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    // PowerShell 进程用同一套白名单；PSModulePath 保留以便模块能被发现。
    const env = filterEnv(baseEnv, BASH_ENV_ALLOWLIST);
    if (baseEnv.PSModulePath) env.PSModulePath = baseEnv.PSModulePath;
    return env;
  }

  /** PowerShell 接受 `\` 路径，Node 侧在 win32 上也用 `\`，直接返回。 */
  toShellPath(hostPath: string): string {
    return hostPath;
  }

  toHostPath(shellPath: string): string {
    return shellPath;
  }

  terminateProcessTree(pid: number, _signal: NodeJS.Signals): void {
    killWindowsProcessTree(pid);
  }
}

/** v0.17：PowerShell 实验性警告，进程生命周期内只打一次。 */
let warned = false;
export function warnPowerShellExperimentalOnce(): void {
  if (warned) return;
  warned = true;
  process.stderr.write(
    "[warn] PowerShell support is experimental. For best results use Git Bash or WSL2.\n",
  );
}
