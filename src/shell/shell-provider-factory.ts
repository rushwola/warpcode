/**
 * ShellProvider 工厂：按 platform 和 WARPCODE_SHELL 选择具体实现。
 *
 * v0.17 起支持四种 shell：
 *   - bash        POSIX bash/zsh（macOS/Linux 默认）
 *   - git-bash    Windows Git for Windows
 *   - wsl         Windows WSL2
 *   - powershell  Windows PowerShell（实验性兜底）
 *
 * WARPCODE_SHELL 可强制指定，取值 auto（默认）/ bash / git-bash / wsl / powershell。
 * 未指定时按 platform 决策：
 *   darwin/linux → bash
 *   win32        → 按 git-bash → wsl → powershell 顺序探测，找到第一个可用的
 */


import { WarpcodeError } from "../utils/errors.js";
import type { ShellPreference } from "../config/types.js";
import { BashShellProvider } from "./bash-shell-provider.js";
import { GitBashShellProvider, detectGitBashPath } from "./git-bash-provider.js";
import { PowerShellProvider, detectPowerShellPath, warnPowerShellExperimentalOnce } from "./powershell-provider.js";
import { detectShellPath } from "./shell-path.js";
import type { ShellProvider, ShellType } from "./shell-provider.js";
import { WslShellProvider, detectWslPath } from "./wsl-provider.js";

export type { ShellType } from "./shell-provider.js";

let cached: ShellProvider | undefined;

/** 重置工厂缓存；仅供测试和 VSCode 扩展注入自定义 provider 使用。 */
export function resetShellProviderCache(): void {
  cached = undefined;
}

/**
 * 显式设置一个 ShellProvider 实例（覆盖自动探测）。
 *
 * v0.18 VSCode 扩展使用：注入一个把输出 tee 到 PseudoTerminal 的包装 provider，
 * 让 bash 命令在 VSCode 终端面板可见。普通 CLI/TUI 不调用此函数。
 */
export function setShellProvider(provider: ShellProvider): void {
  cached = provider;
}

/** 把配置里的 shell 偏好收敛为内部类型；"auto" 单独表示按平台探测。 */
function normalizeShellPreference(
  preference: ShellPreference | undefined,
): ShellType | "auto" {
  if (!preference || preference === "auto") return "auto";
  const allowed: ShellType[] = ["bash", "git-bash", "wsl", "powershell"];
  if (!allowed.includes(preference as ShellType)) {
    throw new WarpcodeError(
      `Unsupported shell preference: ${preference}.`,
      {
        hint:
          'Set "runtime.shell" in warpcode.jsonc to one of: auto, bash, git-bash, wsl, powershell.',
      },
    );
  }
  return preference as ShellType;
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

  throw new WarpcodeError(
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
        throw new WarpcodeError("Git Bash was requested but bash.exe was not found.", {
          hint: "Install Git for Windows (https://git-scm.com) or check PATH.",
        });
      }
      return new GitBashShellProvider(path);
    }
    case "wsl": {
      const path = detectWslPath();
      if (!path) {
        throw new WarpcodeError("WSL was requested but wsl.exe was not found.", {
          hint: "Install WSL2 (wsl --install) and ensure wsl.exe is on PATH.",
        });
      }
      return new WslShellProvider(path);
    }
    case "powershell": {
      const path = detectPowerShellPath();
      if (!path) {
        throw new WarpcodeError("PowerShell was requested but pwsh.exe/powershell.exe was not found.", {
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
 * v0.21：shell 偏好在 bootstrap 早期从 config.runtime.shell 传入（已合并 WARPCODE_SHELL
 * 环境覆盖），本函数不再直读 process.env。首次调用决策后缓存实例，bash 工具/hook 执行器/
 * VSCode pty 后续无参调用拿到同一个 provider。
 *
 * @param preference 配置的 shell 偏好（首次调用时由 bootstrap 传入）；缓存命中时忽略。
 */
export function getShellProvider(preference?: ShellPreference): ShellProvider {
  if (cached) return cached;

  const override = normalizeShellPreference(preference);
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
