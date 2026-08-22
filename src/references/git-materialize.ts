/**
 * git reference 物化层（v1.2.2）。
 *
 * 职责：
 * - 解析 4 种 URL 格式（HTTPS / SSH / `github:owner/repo` / `owner/repo` 默认 github.com）
 * - 计算缓存目录（按 opencode 已验证的规则：`~/.warpcode/repos/<host>/<path>[@<percentEncodedBranch>]`）
 * - flock 自实现（避免引入 proper-lockfile 依赖；用 `fs.openSync(path + ".lock", 'wx')` + PID 文件）
 * - clone / fetch + reset --hard（newest-wins 策略）
 *
 * 不做：
 * - 不调 git credential helper（依赖用户机器 ~/.gitconfig / GIT_TOKEN 环境变量；具体注入
 *   由 git-auth.ts 处理）
 * - 不做 LSP 二进制下载（reference 不影响 LSP server 配置）
 * - 不做 reference 内容索引（由 ProjectIndexService PR-4 负责）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import type { ShellProvider } from "../shell/shell-provider.js";
import { ReferenceMaterializeError, type ParsedGitOrigin } from "./types.js";

/**
 * 把 git URL 解析为 { host, path, branch }。
 *
 * 支持的 4 种格式：
 * - 完整 HTTPS：`https://github.com/owner/repo.git` → host=github.com, path=owner/repo
 * - 完整 SSH：`git@github.com:owner/repo.git` → host=github.com, path=owner/repo（SCP 格式）
 * - `github:owner/repo` → host=github.com, path=owner/repo（简写）
 * - `owner/repo` → host=github.com, path=owner/repo（默认 github.com）
 *
 * @returns 失败时 `{ error: string }`，调用方把它包成 ReferenceMaterializeError。
 */
export function parseRepositorySpec(url: string, branch: string): ParsedGitOrigin | { error: string } {
  if (!url || typeof url !== "string") return { error: "url is empty" };

  // 1. 完整 HTTPS / SSH（git@host:path SCP 形态）
  const httpsMatch = url.match(/^https?:\/\/([^/]+)\/(.+?)(?:\.git)?\/?$/);
  if (httpsMatch) {
    return { host: httpsMatch[1], path: httpsMatch[2], branch };
  }

  const sshMatch = url.match(/^git@([^:]+):(.+?)(?:\.git)?\/?$/);
  if (sshMatch) {
    return { host: sshMatch[1], path: sshMatch[2], branch };
  }

  // 2. github:owner/repo 简写
  const githubMatch = url.match(/^github:([^/]+)\/(.+?)(?:\.git)?\/?$/);
  if (githubMatch) {
    return { host: "github.com", path: `${githubMatch[1]}/${githubMatch[2]}`, branch };
  }

  // 3. owner/repo 简写（默认 github.com）
  const shortMatch = url.match(/^([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (shortMatch) {
    return { host: "github.com", path: `${shortMatch[1]}/${shortMatch[2]}`, branch };
  }

  return { error: `unrecognized git URL format: ${JSON.stringify(url)}` };
}

/**
 * 计算 reference 缓存绝对路径（按 opencode 规则）。
 *
 * - host 与 path 用 / 分隔
 * - 分支用 @ 隔开（分支名 percent-encode 后保留 / 用于 monorepo 多分支）
 *
 * @example
 * cachePathFor({ host: "github.com", path: "org/repo", branch: "main" })
 *   → ~/.warpcode/repos/github.com/org/repo@main
 */
export function cachePathFor(origin: ParsedGitOrigin): string {
  // 用 encodeURIComponent 处理分支名（/ 转 %2F 后保留含义）
  const branchEnc = encodeURIComponent(origin.branch);
  return path.join(os.homedir(), ".warpcode", "repos", origin.host, `${origin.path}@${branchEnc}`);
}

/**
 * flock 自实现：用 fs.openSync(..., 'wx') 创建 lockfile，独占失败则重试；
 * 不引入 proper-lockfile（零新增 npm 依赖）。
 *
 * 失败策略：30s 内每 200ms 重试一次；超过 30s 抛错（说明别的 warpcode 实例长期持有）。
 */
export async function flock(filePath: string, timeoutMs = 30_000): Promise<() => void> {
  const lockPath = `${filePath}.lock`;
  const start = Date.now();
  let lastError: NodeJS.ErrnoException | undefined;

  while (Date.now() - start < timeoutMs) {
    try {
      // 'wx' = exclusive create, fail if exists
      const fd = fs.openSync(lockPath, "wx");
      // 写入 PID + 时间戳，便于人工排查
      const content = `${process.pid}\n${Date.now()}\n`;
      fs.writeSync(fd, content);
      fs.closeSync(fd);
      // 持有锁：返回 release 函数
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore: lock may have been removed externally
        }
      };
    } catch (err) {
      lastError = err as NodeJS.ErrnoException;
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        // 非"已存在"错误（如 EACCES）直接抛
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  throw new Error(`flock timeout after ${timeoutMs}ms on ${lockPath}: ${lastError?.message ?? "unknown"}`);
}

/**
 * spawn git 命令并返回 { exitCode, stdout, stderr }。
 *
 * 不走 ShellProvider（git 是结构化命令，不需要 shell 解释；用 spawn 直接拿 raw stdout/stderr 更稳）。
 * cwd 可选；env 可选（用于注入 GIT_ASKPASS / GIT_TOKEN 等）。
 */
function spawnGit(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      signal: opts.signal,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

    child.on("error", (err) => reject(err));
    child.on("close", (code) => resolve({ exitCode: code, stdout, stderr }));
  });
}

/**
 * 物化单个 git reference：clone 或 fetch+reset。
 *
 * - cachePath 不存在 → clone --depth 1 --branch <branch> <url> <cachePath>
 * - cachePath 已存在 → fetch origin <branch> + reset --hard origin/<branch>
 *
 * @throws ReferenceMaterializeError 当 git 命令失败时
 */
export async function materializeGitRef(
  referenceName: string,
  origin: ParsedGitOrigin,
  url: string,
  shell: ShellProvider, // 暂未直接使用，但保留接口以备未来 shell path 转换
  authEnv: NodeJS.ProcessEnv = {},
  signal?: AbortSignal,
): Promise<{ cachePath: string }> {
  const cachePath = cachePathFor(origin);
  void shell; // 避免 lint 警告——shell 参数为将来支持 git-bash/wsl 而保留

  // 先 mkdir parent（flock 自身不创建目录），否则 'wx' 创建 lock 文件时 ENOENT。
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });

  const release = await flock(cachePath);

  try {
    if (!fs.existsSync(path.join(cachePath, ".git"))) {
      // 不存在 → clone（浅克隆节省空间/时间，reference 是只读源不需要历史）
      const { exitCode, stderr } = await spawnGit(
        ["clone", "--depth", "1", "--branch", origin.branch, "--single-branch", url, cachePath],
        { env: authEnv, signal },
      );
      if (exitCode !== 0) {
        throw new ReferenceMaterializeError(referenceName, "git clone", exitCode, stderr);
      }
      return { cachePath };
    }

    // 已存在 → fetch + reset
    const fetchRes = await spawnGit(
      ["fetch", "--depth", "1", "origin", origin.branch],
      { cwd: cachePath, env: authEnv, signal },
    );
    if (fetchRes.exitCode !== 0) {
      throw new ReferenceMaterializeError(referenceName, "git fetch", fetchRes.exitCode, fetchRes.stderr);
    }

    const resetRes = await spawnGit(
      ["reset", "--hard", `origin/${origin.branch}`],
      { cwd: cachePath, env: authEnv, signal },
    );
    if (resetRes.exitCode !== 0) {
      throw new ReferenceMaterializeError(referenceName, "git reset --hard", resetRes.exitCode, resetRes.stderr);
    }

    return { cachePath };
  } finally {
    release();
  }
}

/**
 * 探测本地 reference 是否落后 remote N commits（用于 status="behind" 显示）。
 *
 * @returns 落后 commit 数（0 表示 up-to-date）；失败返回 undefined（不更新 status）。
 */
export async function commitsBehind(
  cachePath: string,
  branch: string,
  signal?: AbortSignal,
): Promise<number | undefined> {
  // 先 fetch（拿到最新 remote refs）
  const fetchRes = await spawnGit(
    ["fetch", "origin", branch],
    { cwd: cachePath, signal },
  );
  if (fetchRes.exitCode !== 0) return undefined;

  // rev-list --count HEAD..origin/<branch> = 落后数
  const res = await spawnGit(
    ["rev-list", "--count", `HEAD..origin/${branch}`],
    { cwd: cachePath, signal },
  );
  if (res.exitCode !== 0) return undefined;
  const n = parseInt(res.stdout.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}