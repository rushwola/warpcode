/**
 * 二进制探测：判断一个 LSP server 命令是否在本机可执行。
 *
 * 不直接 which(1)（Windows 没有），而是用 spawn --version/--help 做一次极轻量探测。
 * manager 在 spawn 前调用；找不到返回 installHint，避免反复 spawn ENOENT 污染日志。
 *
 * npx/bunx 这类启动器本身几乎总在 PATH 上，但底层包可能没装；对这类命令我们不做
 * --version 探测（npx -y 在缺包时会联网安装，探测反而触发下载），直接视为 found。
 */
import { spawn } from "node:child_process";

const LAUNCHERS = new Set(["npx", "npm", "bunx", "bun", "pnpm", "pnpx", "yarn", "dlx"]);

export type BinaryProbe = {
  found: boolean;
  /** found=false 时给用户的安装引导（来自 server.installHint）。 */
  installHint?: string;
};

/** 命令是否是包启动器（npx/bunx 等）——这类不探测底层包，避免触发联网安装。 */
export function isLauncher(command: string): boolean {
  const base = command.split(/[\\/]/).pop() ?? command;
  // 去掉 .cmd/.exe 后缀（Windows）。
  const name = base.replace(/\.(cmd|exe|ps1)$/i, "");
  return LAUNCHERS.has(name);
}

/**
 * 探测命令是否可执行。
 *
 * 启动器（npx 等）直接视为 found；其余命令用 `command --version`（Windows 下经 shell）
 * 做 5s 超时探测，退出码 0/1 都算存在（--version 不被支持也说明二进制在），ENOENT 才算缺失。
 */
export function probeBinary(command: string): Promise<BinaryProbe> {
  if (isLauncher(command)) return Promise.resolve({ found: true });

  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const child = spawn(command, ["--version"], {
      shell: isWin,
      windowsHide: true,
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      child.kill();
      // 超时也认为存在（server 可能不响应 --version，如某些常驻二进制）。
      resolve({ found: true });
    }, 5000);
    timer.unref?.();

    child.on("error", (error) => {
      clearTimeout(timer);
      // ENOENT = 命令不存在；其余错误（EACCES 等）仍交给真正 spawn 时报错。
      const code = (error as NodeJS.ErrnoException).code;
      resolve({ found: code !== "ENOENT" });
    });
    child.on("exit", () => {
      clearTimeout(timer);
      resolve({ found: true });
    });
  });
}
