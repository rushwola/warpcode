/**
 * Shell 执行抽象。
 *
 * 把不同 shell（以及不同操作系统）的执行差异收敛到一个统一接口，让 bash 工具只负责
 * “收集输出 + 处理超时”，不直接和 `spawn` 的平台细节耦合。这一层与 src/llm、src/web 的
 * provider 抽象同构：上层依赖接口，差异封装在具体实现里。
 *
 * v0.6.2 只实现 bash provider（POSIX bash / zsh，Windows 假设 Git Bash / WSL）。
 * 真正的 OS-level sandbox（容器 / seatbelt / bubblewrap）属于 v1.1。
 */

/** shell 语义家族。POSIX 家族（bash / zsh / sh）统一归为 "bash"。 */
export type ShellType = "bash";

export interface ShellProvider {
  /** shell 语义家族。 */
  readonly type: ShellType;

  /**
   * shell 可执行程序在磁盘上的绝对路径。
   *
   * 例如 macOS 的 `/bin/zsh`、`/opt/homebrew/bin/bash`，Linux 的 `/bin/bash`，兜底 `/bin/sh`。
   * 它指向电脑上真实存在、可执行的那个 shell 程序，由 detectShellPath() 探测得到。
   * 执行命令时作为 spawn 的第一个参数：`spawn(shellPath, ["-c", command])`，相当于在终端
   * 敲 `/bin/bash -c "npm test"`——明确指定用哪个 shell，而不是让系统隐式挑默认 shell。
   */
  readonly shellPath: string;

  /**
   * 传给 spawn 的 shell 参数。
   *
   * 对 bash 返回 `["-c", command]`——用显式 `shellPath + args` 执行，而不是 `shell: true`，
   * 这样可以确定地走指定 shell，避免依赖平台默认 shell。
   */
  getSpawnArgs(command: string): string[];

  /**
   * 计算传给子进程的环境变量。
   *
   * 默认只透传白名单（PATH / HOME / LANG 等运行必需项），剔除 LOOPFORGE_* 等 secret，
   * 避免命令读到敏感信息并通过输出 / 网络泄漏。
   */
  buildChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv;

  /**
   * 终止以 pid 为根的整棵进程树。
   *
   * shell: true / 显式 shell 下，命令会派生子进程（npm → node → worker），只 kill 顶层
   * 会留下孤儿进程。这个方法负责连同子孙进程一起终止。
   */
  terminateProcessTree(pid: number, signal: NodeJS.Signals): void;
}
