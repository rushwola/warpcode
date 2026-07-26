/**
 * v0.14 Hooks：对外统一导出。
 *
 * 使用方式：
 * 1. 创建 HookRegistry，从配置加载
 * 2. 创建 HookExecutor，传入 registry 和 workspace root
 * 3. 在生命周期边界调用 executor.execute()，由 Runtime 持久化返回的日志
 */

export { HookRegistry } from "./registry.js";
export { HookExecutor } from "./executor.js";
export { loadHooksConfig } from "./config.js";

export * from "./types.js";
