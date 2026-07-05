import { spawn } from "node:child_process";

import type { ShellProvider } from "./shell-provider.js";

/**
 * bash 子进程的环境变量白名单。
 *
 * 默认只把这些运行必需的变量透传给命令，避免命令读到 LOOPFORGE_API_KEY 等 secret
 * 并通过输出 / 网络泄漏。这是 shell 执行的安全策略（而非数值上限），所以和使用它的
 * BashShellProvider 放在一起，而不是放进 limits.ts。白名单从严，按需扩展。
 */
const BASH_ENV_ALLOWLIST: readonly string[] = [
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
  // GH_TOKEN 是 gh CLI 官方优先识别的 token；GITHUB_TOKEN 在 GitHub Actions 等 CI 环境
  // 下自动注入，多个 GitHub 相关工具（gh、hub、各种脚本）都认它。两个都放行以兼容常见配置。
  "GH_TOKEN",
  "GITHUB_TOKEN",
];

/**
 * POSIX bash / zsh 的 ShellProvider 实现。
 *
 * 用显式 `shellPath -c command` 执行（而非 `spawn(cmd, { shell: true })`），确定地走探测到的
 * shell；并负责环境白名单和进程树终止。
 */
export class BashShellProvider implements ShellProvider {
  readonly type = "bash" as const;

  constructor(readonly shellPath: string) {}

  /**
   * 返回传给 spawn 的 shell 参数。
   *
   * 命令以 `shellPath -c "<command>"` 的形式执行：`-c` 让 bash / zsh / sh 把后面的字符串
   * 当作一段命令来跑。用显式 shell + 参数（而非 `spawn(cmd, { shell: true })`），可以确定地
   * 走探测到的那个 shell，不依赖平台默认 shell。
   */
  getSpawnArgs(command: string): string[] {
    return ["-c", command];
  }

  /**
   * 计算传给子进程的环境变量。
   *
   * 只透传白名单（BASH_ENV_ALLOWLIST）里的变量，默认从严：未在白名单里的变量——包括
   * LOOPFORGE_API_KEY / LOOPFORGE_WEB_SEARCH_API_KEY 等 secret——一律不传给子进程，
   * 避免命令读到敏感信息后通过输出 / 网络泄漏。这是 secret 脱敏之外的另一道防线
   * （白名单减少 secret 进入命令的机会，脱敏兜底命令仍打印出来的情况）。
   */
  buildChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const childEnv: NodeJS.ProcessEnv = {};
    for (const key of BASH_ENV_ALLOWLIST) {
      const value = baseEnv[key];
      if (value !== undefined) {
        childEnv[key] = value;
      }
    }
    return childEnv;
  }

  /**
   * 终止以 pid 为根的整棵进程树。
   *
   * 命令通过 shell 执行时会派生子进程（npm → node → worker），超时清理必须连同子孙进程
   * 一起终止，否则只杀顶层 shell 会留下孤儿进程继续占资源。两个平台机制不同：
   *
   * - **POSIX**：runBashCommand 里 spawn 用了 detached:true，让子进程独立成一个进程组
   *   （组 id = 子进程 pid）。这里用**负的 pid** 给整个进程组发信号，一次性终止组内所有进程。
   * - **Windows**：没有进程组这套，转交 killWindows 用 `taskkill /T` 杀整棵树。
   *
   * 兜底：POSIX 下进程组可能已退出导致 `process.kill(-pid)` 抛错，再尝试杀单个进程；
   * 仍失败说明进程已不存在，忽略即可。
   */
  terminateProcessTree(pid: number, signal: NodeJS.Signals): void {
    if (process.platform === "win32") {
      this.killWindows(pid, signal);
      return;
    }

    try {
      /** 负 pid = 给整个进程组发信号，连同子孙进程一起终止。 */
      process.kill(-pid, signal);
    } catch {
      /** 进程组可能已退出；兜底尝试杀单个进程。 */
      try {
        process.kill(pid, signal);
      } catch {
        /** 进程已不存在，忽略。 */
      }
    }
  }

  /**
   * 在 Windows 上终止以 pid 为根的整棵进程树。
   *
   * Windows 没有 POSIX 的进程组（`process.kill(-pid)`）那套机制，所以单独处理：用系统自带的
   * `taskkill /T /F` —— `/T` 连同所有子进程一起杀（terminate tree），`/F` 强制终止。
   *
   * 注意 taskkill 是异步派生的子进程，这里不等待它完成（fire-and-forget），因为终止是
   * 超时清理的尽力而为操作，不阻塞主流程。万一连 taskkill 都派生失败（极少见），退化为
   * 用 process.kill 杀单个进程，至少终止顶层 shell。
   *
   * 说明：这是 v0.6.2 对 Windows 的最小处理；更完整的 Windows 进程树语义（Job Object 等）
   * 留待 v0.16 完整 Windows 支持。
   */
  private killWindows(pid: number, signal: NodeJS.Signals): void {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        /** 进程已不存在，忽略。 */
      }
    }
  }
}
