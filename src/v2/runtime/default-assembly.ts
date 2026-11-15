/**
 * 内置插件目录：把三个内置人体插件包成 loader 认识的 thunk Map。
 *
 * 为什么用动态 import 而非静态：loader 的内置来源契约就是
 * `() => Promise<Plugin>`（与 file 插件的动态 import 同构），两路才能在
 * mountPlugin() 无感汇聚。specifier 显式写 .js——NodeNext 要求，且 tsx/vitest
 * 走 esbuild 转译时 .js 同样解析到 .ts 源，tsc 构建后 dist 里则是真实 .js。
 */
import type { Kernel, Plugin } from "../kernel/index.js";
import { DEFAULT_ASSEMBLY_REFS } from "../plugins/loader/index.js";

export interface BuiltinThunkOptions {
  kernel: Kernel;
  /** 工作区根：core-zang 的 config/workspace 定位在其下。 */
  root: string;
  /** 测试注入的 auth.json 路径；缺省走 core-zang 的 ~/.warpcode 兜底。 */
  authFilePath?: string;
  /** config mtime 轮询间隔；测试调小。 */
  configPollIntervalMs?: number;
}

/** 构造内置三插件的 thunk 目录；键与 loader 的 DEFAULT_ASSEMBLY_REFS 严格对齐。 */
export function createBuiltinThunks(options: BuiltinThunkOptions): Map<string, () => Promise<Plugin>> {
  const thunks = new Map<string, () => Promise<Plugin>>();

  thunks.set("builtin:core-zang", async () => {
    const { createCoreZangPlugin } = await import("../plugins/core-zang/index.js");
    return createCoreZangPlugin({
      root: options.root,
      ...(options.authFilePath !== undefined ? { authFilePath: options.authFilePath } : {}),
      ...(options.configPollIntervalMs !== undefined
        ? { configPollIntervalMs: options.configPollIntervalMs }
        : {}),
    });
  });

  thunks.set("builtin:base", async () => {
    const { createBasePlugin } = await import("../plugins/base/index.js");
    return createBasePlugin();
  });

  thunks.set("builtin:turn-runner", async () => {
    const { createTurnRunnerPlugin } = await import("../plugins/turn-runner/index.js");
    // 驱动是内核的直接使用者，kernel 经闭包注入而非脏腑查找。
    return createTurnRunnerPlugin({ kernel: options.kernel });
  });

  // 防御：默认清单与 thunk 键一旦漂移，启动即 loud fail，不把缺件留到运行期。
  for (const ref of DEFAULT_ASSEMBLY_REFS) {
    if (!thunks.has(ref)) throw new Error(`内置目录缺件：${ref} 没有对应 thunk`);
  }
  return thunks;
}
