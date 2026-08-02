/**
 * Windows / POSIX 路径纯函数转换。
 *
 * 这组函数不依赖 Node 的 path 模块（避免 win32/posix 解析差异），全部按字符串规则处理。
 * 它们被 git-bash / wsl provider 用于宿主路径和 shell 路径之间的双向转换。
 *
 * 设计原则：
 *   - 只处理绝对路径；相对路径原样返回（调用方不应该把相对路径传进来）
 *   - 反斜杠和正斜杠都接受作为输入
 *   - 无法识别 drive letter 的输入原样返回（例如 UNC 路径、网络路径）
 */

const WINDOWS_ABSOLUTE_RE = /^([A-Za-z]):[\\/](.*)$/;
const GIT_BASH_DRIVE_RE = /^\/([a-z])(?:\/(.*))?$/;
const WSL_DRIVE_RE = /^\/mnt\/([a-z])(?:\/(.*))?$/;

/** 判断输入是否是 Windows 绝对路径（`C:\...` 或 `C:/...`）。 */
export function isWindowsAbsolutePath(p: string): boolean {
  return WINDOWS_ABSOLUTE_RE.test(p);
}

/**
 * `C:\foo\bar` → `/c/foo/bar`
 *
 * - 反斜杠统一换成正斜杠
 * - drive letter 小写
 * - 已经是 `/x/...` 形式的输入原样返回（幂等）
 * - 非 Windows 绝对路径原样返回
 */
export function toGitBashPath(hostPath: string): string {
  if (!isWindowsAbsolutePath(hostPath)) return hostPath;
  const match = hostPath.match(WINDOWS_ABSOLUTE_RE);
  if (!match) return hostPath;
  const [, drive, rest] = match as [string, string, string];
  const normalized = (rest ?? "").replace(/\\/g, "/");
  return normalized ? `/${drive.toLowerCase()}/${normalized}` : `/${drive.toLowerCase()}`;
}

/**
 * `C:\foo\bar` → `/mnt/c/foo/bar`（WSL 形式）。
 * 规则同 toGitBashPath，只是挂载点前缀不同。
 */
export function toWslPath(hostPath: string): string {
  if (!isWindowsAbsolutePath(hostPath)) return hostPath;
  const match = hostPath.match(WINDOWS_ABSOLUTE_RE);
  if (!match) return hostPath;
  const [, drive, rest] = match as [string, string, string];
  const normalized = (rest ?? "").replace(/\\/g, "/");
  return normalized
    ? `/mnt/${drive.toLowerCase()}/${normalized}`
    : `/mnt/${drive.toLowerCase()}`;
}

/**
 * `/c/foo/bar` → `C:\foo\bar`（Git Bash 反向）。
 * 不是 drive 路径形式的输入原样返回。
 */
export function fromGitBashPath(shellPath: string): string {
  const match = shellPath.match(GIT_BASH_DRIVE_RE);
  if (!match) return shellPath;
  const [, drive, rest] = match as [string, string, string | undefined];
  const body = rest ? rest.replace(/\//g, "\\") : "";
  return `${drive.toUpperCase()}:\\${body}`;
}

/**
 * `/mnt/c/foo/bar` → `C:\foo\bar`（WSL 反向）。
 */
export function fromWslPath(shellPath: string): string {
  const match = shellPath.match(WSL_DRIVE_RE);
  if (!match) return shellPath;
  const [, drive, rest] = match as [string, string, string | undefined];
  const body = rest ? rest.replace(/\//g, "\\") : "";
  return `${drive.toUpperCase()}:\\${body}`;
}
