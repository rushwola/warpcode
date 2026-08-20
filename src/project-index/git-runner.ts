/**
 * 只读 git 命令执行器。
 *
 * 为什么不直接用 bash 工具跑 git：FileIndex 构建是内核基础设施，不应经过权限门控、
 * 审计日志或 shell 字符串解析；而且把命令拼成字符串再交给 shell -c 会引入注入面。
 * 这里直接 spawn("git", args)（参数数组，不走 shell），用 ShellProvider 的
 * buildChildEnv 获得带 PATH 的净化环境，超时则终止整棵进程树。
 *
 * 安全约定：只用于 read-only 子命令（ls-files、rev-parse、log、status 等）；
 * 任何写操作都不应经过这里。
 */
import { spawn } from "node:child_process";

import { getShellProvider } from "../shell/shell-provider-factory.js";

export type GitResult = {
  ok: boolean;
  stdout: string;
  /** 退出码或超时/错误标记；调用方一般只看 ok。 */
  code: number | "timeout" | "error";
};

/**
 * 在指定 cwd 下执行一条只读 git 命令。
 *
 * @returns 永远 resolve（不抛），由 ok 字段表达成功与否。git 不存在、非 git 仓库、
 *          超时都返回 ok:false，让调用方走兜底逻辑。
 */
export function runGit(
  args: string[],
  options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<GitResult> {
  const shell = getShellProvider();
  const timeoutMs = options.timeoutMs ?? 5000;

  return new Promise<GitResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", args, {
        cwd: options.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        env: shell.buildChildEnv(process.env),
      });
    } catch {
      resolve({ ok: false, stdout: "", code: "error" });
      return;
    }

    let stdout = "";
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        shell.terminateProcessTree(child.pid, "SIGTERM");
      }
    }, timeoutMs);

    const onAbort = () => {
      if (child.pid !== undefined) {
        shell.terminateProcessTree(child.pid, "SIGTERM");
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      // git ls-files 输出可能很大，但只取文本；这里直接累计，调用方负责分行与限量。
      stdout += chunk.toString("utf8");
    });
    // stderr 故意丢弃：只读探测命令的失败信息对索引无价值，且可能含路径泄漏。
    child.stderr?.resume();

    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ ok: false, stdout: "", code: "error" });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        ok: !timedOut && code === 0,
        stdout,
        code: timedOut ? "timeout" : (code ?? "error"),
      });
    });
  });
}

/** 判断给定目录是否在 git 工作树内（用于决定走 git 还是 workspace 兜底）。 */
export async function isInsideGitWorkTree(cwd: string, signal?: AbortSignal): Promise<boolean> {
  const result = await runGit(
    ["rev-parse", "--is-inside-work-tree"],
    { cwd, timeoutMs: 2000, signal },
  );
  return result.ok && result.stdout.trim() === "true";
}
