/**
 * ShellProvider 工厂：按 platform 和 AGENT_LOOM_SHELL 选择具体实现。
 *
 * v0.17 起支持四种 shell：
 *   - bash        POSIX bash/zsh（macOS/Linux 默认）
 *   - git-bash    Windows Git for Windows
 *   - wsl         Windows WSL2
 *   - powershell  Windows PowerShell（实验性兜底）
 *
 * AGENT_LOOM_SHELL 可强制指定，取值 auto（默认）/ bash / git-bash / wsl / powershell。
 * 未指定时按 platform 决策：
 *   darwin/linux → bash
 *   win32        → 按 git-bash → wsl → powershell 顺序探测，找到第一个可用的
 */


import { AgentLoomError } from "../utils/errors.js";
import { BashShellProvider } from "./bash-shell-provider.js";
import { GitBashShellProvider, detectGitBashPath } from "./git-bash-provider.js";
import { PowerShellProvider, detectPowerShellPath, warnPowerShellExperimentalOnce } from "./powershell-provider.js";
import { detectShellPath } from "./shell-path.js";
import type { ShellProvider, ShellType } from "./shell-provider.js";
import { WslShellProvider, detectWslPath } from "./wsl-provider.js";

export type { ShellType } from "./shell-provider.js";

let cached: ShellProvider | undefined;

/** 重置工厂缓存；仅供测试使用。 */
export function resetShellProviderCache(): void {
  cached = undefined;
}

function resolveShellOverride(): ShellType | "auto" {
  const raw = process.env.AGENT_LOOM_SHELL?.trim().toLowerCase();
  if (!raw) return "auto";
  if (raw === "auto" || raw === "bash" || raw === "git-bash" || raw === "wsl" || raw === "powershell") {
    return raw;
  }
  throw new AgentLoomError(
    `Unsupported AGENT_LOOM_SHELL value: ${raw}`,
    { hint: "Allowed values: auto, bash, git-bash, wsl, powershell." },
  );
}

function createPosixBash(): ShellProvider {
  return new BashShellProvider(detectShellPath());
}

function createWindowsAuto(): ShellProvider {
  const gitBash = detectGitBashPath();
  if (gitBash) return new GitBashShellProvider(gitBash);

  const wsl = detectWslPath();
  if (wsl) return new WslShellProvider(wsl);

  const ps = detectPowerShellPath();
  if (ps) {
    warnPowerShellExperimentalOnce();
    return new PowerShellProvider(ps);
  }

  throw new AgentLoomError(
    "No supported shell found on Windows.",
    {
      hint:
        "Install Git for Windows (https://git-scm.com) or WSL2 (wsl --install), then restart your terminal.",
    },
  );
}

function createForced(type: ShellType): ShellProvider {
  switch (type) {
    case "bash":
      return createPosixBash();
    case "git-bash": {
      const path = detectGitBashPath();
      if (!path) {
        throw new AgentLoomError("Git Bash was requested but bash.exe was not found.", {
          hint: "Install Git for Windows (https://git-scm.com) or check PATH.",
        });
      }
      return new GitBashShellProvider(path);
    }
    case "wsl": {
      const path = detectWslPath();
      if (!path) {
        throw new AgentLoomError("WSL was requested but wsl.exe was not found.", {
          hint: "Install WSL2 (wsl --install) and ensure wsl.exe is on PATH.",
        });
      }
      return new WslShellProvider(path);
    }
    case "powershell": {
      const path = detectPowerShellPath();
      if (!path) {
        throw new AgentLoomError("PowerShell was requested but pwsh.exe/powershell.exe was not found.", {
          hint: "Install PowerShell 7+ (https://aka.ms/powershell) or use Git Bash/WSL.",
        });
      }
      warnPowerShellExperimentalOnce();
      return new PowerShellProvider(path);
    }
  }
}

/**
 * 获取当前进程使用的 ShellProvider（懒加载 + 缓存）。
 *
 * 第一次调用时按 AGENT_LOOM_SHELL / process.platform 决策，并打印一行 `[shell] using ...` 到 stderr，
 * 方便用户反馈问题时贴出 shell 类型。
 */
export function getShellProvider(): ShellProvider {
  if (cached) return cached;

  const override = resolveShellOverride();
  const platform = process.platform;

  let provider: ShellProvider;
  if (override === "auto") {
    provider = platform === "win32" ? createWindowsAuto() : createPosixBash();
  } else {
    provider = createForced(override);
  }

  process.stderr.write(`[shell] using ${provider.type} at ${provider.shellPath}\n`);
  cached = provider;
  return provider;
}
