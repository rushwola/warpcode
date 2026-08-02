import { accessSync, constants as fsConstants } from "node:fs";
import path from "node:path";

import { AgentLoomError } from "../utils/errors.js";

/**
 * 探测可用的 shell 可执行文件路径。
 *
 * 不硬编码 `/bin/sh`，而是按偏好顺序在常见位置查找 bash / zsh，找到第一个可执行的就用。
 * 这样能适配 macOS（zsh 默认、Homebrew bash 在 /opt/homebrew/bin）、各 Linux 发行版，
 * 以及用户通过 $SHELL 指定的偏好。
 *
 * v0.6.2 只探测 POSIX shell；Windows 下若装了 Git Bash / WSL，其 bash 通常也落在这些
 * 候选路径或 PATH 中。如果一个可执行 shell 都找不到（典型是没装 bash 的纯 Windows），
 * 抛出清晰错误提示安装，而不是兜底一个可能不存在的路径——`/bin/sh` 在 Windows 上并不存在，
 * 盲目返回它只会让后续 spawn 报晦涩的 ENOENT。
 */

/** 候选 shell 安装目录。 */
const CANDIDATE_DIRS = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];

/** 支持的 shell 名，按通用性排序（bash 优先，其次 zsh）。 */
const SHELL_NAMES = ["bash", "zsh"];

/** 判断一个路径是否是可执行文件。 */
function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析出要使用的 shell 路径。
 *
 * 顺序：
 * 1. $SHELL 若指向 bash / zsh 且可执行，优先使用（尊重用户偏好）。
 * 2. 否则在候选目录里按 bash → zsh 找第一个可执行的。
 * 3. 兜底验证 /bin/sh 是否可执行（POSIX 系统通常存在）；连它都没有则抛错。
 */
export function detectShellPath(): string {
  const envShell = process.env.SHELL?.trim();
  if (envShell && (envShell.includes("bash") || envShell.includes("zsh")) && isExecutable(envShell)) {
    return envShell;
  }

  for (const name of SHELL_NAMES) {
    for (const dir of CANDIDATE_DIRS) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) {
        return candidate;
      }
    }
  }

  /**
   * 兜底 /bin/sh，但必须先验证它真的可执行。
   *
   * POSIX 系统上 /bin/sh 通常存在；纯 Windows（未装 Git Bash / WSL）上它不存在，
   * 此时与其返回一个不存在的路径让 spawn 报 ENOENT，不如给出可操作的清晰错误。
   */
  if (isExecutable("/bin/sh")) {
    return "/bin/sh";
  }

  throw new AgentLoomError(
    "No supported shell (bash/zsh) found. The bash tool needs a POSIX shell; on Windows install Git Bash or WSL.",
    {
      hint:
        process.platform === "win32"
          ? "Install Git for Windows (https://git-scm.com) or WSL2 (wsl --install), then restart your terminal."
          : "Install bash or zsh using your system package manager (apt install bash, brew install bash, etc.).",
    },
  );
}

