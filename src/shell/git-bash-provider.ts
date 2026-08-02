/**
 * Windows 上的 Git for Windows bash provider。
 *
 * shellPath 探测 Git for Windows 的常见安装位置：
 *   - C:\Program Files\Git\bin\bash.exe
 *   - C:\Program Files (x86)\Git\bin\bash.exe
 *   - PATH 里的 bash.exe（where bash）
 *
 * 路径转换：Git Bash 用 `/c/...` 形式访问 C 盘，而 Node 侧拿到的是 `C:\...`。
 * 环境白名单沿用 POSIX 的 allow list（PATH/HOME 等在 Git Bash 里也认）。
 */

import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter } from "node:path";

import { BASH_ENV_ALLOWLIST, filterEnv } from "./bash-shell-provider.js";
import { fromGitBashPath, toGitBashPath } from "./path-convert.js";
import type { ShellProvider } from "./shell-provider.js";
import { killWindowsProcessTree } from "./win-process-tree.js";

/** Git for Windows 候选安装目录（amd64 优先，再 x86）。 */
const GIT_BASH_CANDIDATES = [
  "C:\\Program Files\\Git\\bin\\bash.exe",
  "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
];

function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 探测 Git Bash 可执行文件路径。
 *
 * 先查固定安装位置；都没有时在 PATH 中找 bash.exe。找不到返回 null（factory 会决定 fallback）。
 */
export function detectGitBashPath(): string | null {
  for (const candidate of GIT_BASH_CANDIDATES) {
    if (isExecutable(candidate)) return candidate;
  }

  // PATH 中查找：Windows 上 where.exe 可以列，但为了不 spawn，直接切 PATH 遍历。
  const pathExt = process.env.PATH ?? "";
  for (const dir of pathExt.split(delimiter)) {
    if (!dir) continue;
    const candidate = `${dir}\\bash.exe`;
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export class GitBashShellProvider implements ShellProvider {
  readonly type = "git-bash" as const;

  constructor(readonly shellPath: string) {}

  getSpawnArgs(command: string): string[] {
    return ["-c", command];
  }

  buildChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    // Git Bash 继承同一套白名单；MSYS 相关变量默认不传（避免路径转换被用户的 MSYS 配置干扰）。
    return filterEnv(baseEnv, BASH_ENV_ALLOWLIST);
  }

  toShellPath(hostPath: string): string {
    return toGitBashPath(hostPath);
  }

  toHostPath(shellPath: string): string {
    return fromGitBashPath(shellPath);
  }

  terminateProcessTree(pid: number, _signal: NodeJS.Signals): void {
    killWindowsProcessTree(pid);
  }
}
