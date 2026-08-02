/**
 * Shell 执行抽象。
 *
 * 把不同 shell（以及不同操作系统）的执行差异收敛到一个统一接口，让 bash 工具只负责
 * “收集输出 + 处理超时”，不直接和 `spawn` 的平台细节耦合。这一层与 src/llm、src/web 的
 * provider 抽象同构：上层依赖接口，差异封装在具体实现里。
 *
 * v0.17 扩展为四个 type：
 *   - bash        POSIX bash/zsh（macOS/Linux）
 *   - git-bash    Windows 上的 Git for Windows bash.exe
 *   - wsl         通过 wsl.exe 执行（Windows Subsystem for Linux）
 *   - powershell  Windows PowerShell / pwsh（实验性）
 *
 * 真正的 OS-level sandbox（容器 / seatbelt / bubblewrap）属于 v1.1。
 */

export type ShellType = "bash" | "git-bash" | "wsl" | "powershell";

export interface ShellProvider {
  /** shell 语义家族。 */
  readonly type: ShellType;

  /**
   * shell 可执行程序在磁盘上的绝对路径（或 wsl.exe 这种 PATH 中的命令名）。
   *
   * 执行命令时作为 spawn 的第一个参数：`spawn(shellPath, getSpawnArgs(command))`。
   */
  readonly shellPath: string;

  /**
   * 传给 spawn 的 shell 参数（不含 shellPath 本身）。
   *
   * bash family 返回 `["-c", command]`；powershell 返回 `["-NoProfile", "-NoLogo", "-Command", command]`；
   * wsl 返回 `["--", "bash", "-c", command]`。
   */
  getSpawnArgs(command: string): string[];

  /**
   * 计算传给子进程的环境变量。
   *
   * 默认只透传白名单（PATH / HOME / LANG 等运行必需项），剔除 AGENT_LOOM_* 等 secret。
   */
  buildChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv;

  /**
   * 终止以 pid 为根的整棵进程树。
   *
   * shell: true / 显式 shell 下，命令会派生子进程（npm → node → worker），只 kill 顶层
   * 会留下孤儿进程。这个方法负责连同子孙进程一起终止。
   */
  terminateProcessTree(pid: number, signal: NodeJS.Signals): void;

  /**
   * 把宿主（Node.js）侧的绝对路径转成该 shell 能理解的路径形式。
   *
   * - bash on macOS/Linux: 原样返回
   * - git-bash:            `C:\foo\bar` → `/c/foo/bar`
   * - wsl:                 `C:\foo\bar` → `/mnt/c/foo/bar`
   * - powershell:          原样返回（PowerShell 接受 `\`）
   *
   * 相对路径原样返回，不做转换。
   */
  toShellPath(hostPath: string): string;

  /**
   * 把 shell 输出里的路径转回宿主路径。
   *
   * bash on macOS/Linux / powershell: 原样返回
   * git-bash: `/c/foo/bar` → `C:\foo\bar`
   * wsl:      `/mnt/c/foo/bar` → `C:\foo\bar`
   *
   * 注意：这个反向转换是尽力而为（best-effort），只对能识别出 drive 挂载的路径做转换；
   * 其他路径原样返回。bash 工具不在主链路调用它——它留给需要把 shell 输出里的路径
   * 喂回文件工具的场景（例如 grep 输出路径）。
   */
  toHostPath(shellPath: string): string;
}
