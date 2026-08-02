/**
 * Windows 进程树终止：封装 `taskkill /pid <pid> /T /F`。
 *
 * `/T` 终止整棵进程树（含所有子孙进程），`/F` 强制终止。
 * taskkill 是 Windows 自带工具，不引入新依赖。
 *
 * 仅在 Windows 上调用；POSIX 侧 BashShellProvider 用 `process.kill(-pid)` 杀进程组。
 */

import { spawn } from "node:child_process";

/**
 * 异步触发 taskkill，不等待完成（fire-and-forget）。
 *
 * 终止是超时清理路径上的尽力而为操作，不应该阻塞主流程；
 * taskkill 本身很快，但我们仍不 await 它——和 POSIX 侧 process.kill 的非阻塞语义一致。
 *
 * 如果连 taskkill 都无法启动（极少见，例如 PATH 被破坏），静默忽略：
 * 进程组/作业本身已经被超时处理放弃，留给 OS 回收。
 */
export function killWindowsProcessTree(pid: number): void {
  try {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  } catch {
    // 尽力而为：taskkill 启动失败时什么也不做
  }
}
