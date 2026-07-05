/**
 * gh CLI 能力检测。
 *
 * v0.10 Git Workflow 需要知道宿主环境是否安装了 GitHub CLI（gh）以及是否已认证，
 * 才能在 bash 工具 description 里给出正确的 PR 创建指引：
 *
 * - gh 可用且已认证 → 教模型用 `gh pr create` 创建 PR（含 HEREDOC body 示例）
 * - gh 可用但未认证 → 提示 push 后运行 `gh auth login`
 * - gh 未安装 → 提示可以安装 gh 或在网页上手动创建 PR
 *
 * 设计原则：
 * - **不抛异常**：gh 缺失不是错误，只是能力降级。任何失败都返回 { available: false }。
 * - **超时保护**：execFile 最长等 5 秒，避免 gh 因网络/锁文件卡住 bootstrap。
 * - **在 workspace.root 下执行**：gh auth status 会读当前目录的 git 配置？不——gh auth
 *   是全局配置，与 cwd 无关；但稳妥起见仍用 workspace.root 作为 cwd，避免误读其他目录。
 *
 * 参考 shell-path.ts 的 detectShellPath() 模式，但不做 PATH 搜索——直接 execFile `gh`，
 * 让 OS 走 PATH 查找，同时拿到版本号输出。比手动遍历 PATH 更简洁可靠。
 */

import { execFile } from "node:child_process";

/**
 * gh CLI 的能力状态。
 *
 * 三个字段互相关联：available=true 才可能 authenticated=true；
 * available=false 时 path/version/authenticated 都无意义。
 */
export type GhCliCapabilities = {
  /** 是否在 PATH 里找到了可执行的 gh 命令。 */
  available: boolean;
  /** gh 是否已经登录（gh auth status 退出码为 0）。 */
  authenticated: boolean;
  /** gh 可执行文件的路径（available=true 时填充）。 */
  path?: string;
  /** gh --version 的输出（available=true 时填充）。 */
  version?: string;
};

/** 检测单个命令的超时时间（毫秒）。 */
const DETECT_TIMEOUT_MS = 5000;

/**
 * 检测宿主环境中 gh CLI 的可用性和认证状态。
 *
 * 两步：
 * 1. 跑 `gh --version`，退出码 0 且能解析出版本号 → available=true
 * 2. 如果 gh 可用，再跑 `gh auth status`，退出码 0 → authenticated=true
 *
 * 任何一步失败（找不到命令、超时、退出码非零）都降级返回，不抛异常。
 */
export async function detectGhCli(workspace: { root: string }): Promise<GhCliCapabilities> {
  const unavailable: GhCliCapabilities = { available: false, authenticated: false };

  // ─── 第一步：检查 gh 是否存在并拿版本号 ─────────────────────────────
  let versionOutput: string;
  try {
    versionOutput = await execFileAsync("gh", ["--version"], {
      cwd: workspace.root,
      timeout: DETECT_TIMEOUT_MS,
      env: process.env,
    });
  } catch {
    // ENOENT（找不到命令）、超时、非零退出都视为 gh 不可用
    return unavailable;
  }

  // gh --version 输出类似：
  //   gh version 2.42.1 (2024-01-16)
  //   https://github.com/cli/cli/releases/tag/v2.42.1
  const firstLine = versionOutput.split("\n")[0]?.trim() ?? "";
  const path = await resolveGhPath().catch(() => undefined);

  // ─── 第二步：检查是否已认证 ────────────────────────────────────────
  // gh auth status 在已登录时退出码 0，未登录时非零（即使网络错误也非零）。
  // 这里我们不关心具体失败原因（没登录 vs 网络不通），只要非零就认为未认证——
  // 模型拿到"未认证"的提示后会建议用户先 gh auth login，行为是对的。
  let authenticated = false;
  try {
    await execFileAsync("gh", ["auth", "status"], {
      cwd: workspace.root,
      timeout: DETECT_TIMEOUT_MS,
      env: process.env,
    });
    authenticated = true;
  } catch {
    authenticated = false;
  }

  return {
    available: true,
    authenticated,
    path,
    version: firstLine || undefined,
  };
}

/**
 * 用 child_process.execFile 跑命令并收集 stdout 的 Promise 封装。
 *
 * 不继承 stdin/stdout/stderr，stdout 全量收集后 resolve；失败（非零退出、超时、找不到命令）reject。
 * 不收集 stderr（gh auth status 把帮助信息打到 stderr，我们只关心退出码）。
 */
function execFileAsync(
  file: string,
  args: string[],
  options: { cwd: string; timeout: number; env: NodeJS.ProcessEnv },
): Promise<string> {
  return new Promise((resolve, reject) => {
    /**
     * 用 execFile + callback 形式。execFile 默认 stdio=['pipe','pipe','pipe']，
     * 我们在回调里只读 stdout，stderr 让系统回收即可。gh auth status 未登录时 stderr 会有提示，
     * 但我们只关心退出码（通过 error 参数判断），不收集 stderr 内容。
     *
     * 类型用 any 是因为 Node.js 的 execFile 回调类型在不同 encoding 选项下重载较多，
     * 这里逻辑很简单（只判 error 是否存在、把 stdout 转字符串），any 足够安全。
     */
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeout,
        env: options.env,
        maxBuffer: 4 * 1024, // gh --version 输出很短，4K 足够
      },
      (error: any, stdout: any) => {
        if (error) {
          reject(error);
          return;
        }
        const text = typeof stdout === "string" ? stdout : stdout?.toString("utf8") ?? "";
        resolve(text);
      },
    )?.unref?.();
  });
}

/**
 * 解析 gh 可执行文件的绝对路径。
 *
 * 优先用 `which gh`（Unix）/ `where gh`（Windows）。失败时返回 undefined——
 * path 字段只是展示用途（bootstrap 日志/调试），能力检测不依赖它。
 */
async function resolveGhPath(): Promise<string | undefined> {
  const command = process.platform === "win32" ? "where" : "which";
  try {
    const output = await execFileAsync(command, ["gh"], {
      cwd: process.cwd(),
      timeout: DETECT_TIMEOUT_MS,
      env: process.env,
    });
    return output.split("\n")[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}
