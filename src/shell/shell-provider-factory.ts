import { BashShellProvider } from "./bash-shell-provider.js";
import { detectShellPath } from "./shell-path.js";
import type { ShellProvider } from "./shell-provider.js";

/**
 * 进程内缓存的 ShellProvider。
 *
 * shell 路径探测涉及文件系统检查，没必要每条命令都重做。第一次创建后缓存复用，
 * 与 temp/claude 的 memoize(getShellConfig) 思路一致。
 */
let cached: ShellProvider | undefined;

/**
 * 获取当前进程使用的 ShellProvider。
 *
 * 用工厂 + 懒缓存而非在 main.ts 注入：bash 工具仍是模块级 const，无需改依赖注入链。
 *
 * 为什么现在不按平台分流：v0.6.2 的设计是**全平台统一用 bash**（Windows 也假设 Git Bash /
 * WSL，不自动切 PowerShell，见 docs/architecture/shell-execution.md）。因此当前唯一可选的
 * provider 就是 BashShellProvider——加 `switch (process.platform)` 只会得到单分支死代码。
 *
 * 真正的平台 / 配置分流（如 Windows 上选 PowerShell）会随 v0.16 的 PowerShellProvider
 * 一起加入这里——这个工厂就是为容纳那个分流而存在的，只是现在分流的目标只有一个。
 */
export function getShellProvider(): ShellProvider {
  if (!cached) {
    cached = new BashShellProvider(detectShellPath());
  }
  return cached;
}

/** 仅供测试重置缓存。 */
export function resetShellProviderCache(): void {
  cached = undefined;
}
