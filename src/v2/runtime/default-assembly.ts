/**
 * 内置插件目录：把内置人体插件包成 loader 认识的 thunk Map。
 *
 * 为什么用动态 import 而非静态：loader 的内置来源契约就是
 * `() => Promise<Plugin>`（与 file 插件的动态 import 同构），两路才能在
 * mountPlugin() 无感汇聚。specifier 显式写 .js——NodeNext 要求，且 tsx/vitest
 * 走 esbuild 转译时 .js 同样解析到 .ts 源，tsc 构建后 dist 里则是真实 .js。
 *
 * α3 起目录从三件套扩为六件套、β2 扩为七件套（与 loader 的 DEFAULT_ASSEMBLY_REFS
 * 严格同序）：新增的 tool-meridian 需要权限询问网关——它是宿主设施（生产
 * PermissionGate / 测试 ScriptedPermission），不能由插件自己 new，故经
 * BuiltinThunkOptions.permission 显式下传；observability 需要宿主单例投影总线，
 * 经 BuiltinThunkOptions.projection 下传；两个参考工具只挂 tool: 服务、无额外构造参数。
 */
import type { Kernel, Plugin } from "../kernel/index.js";
import type { ProjectionBus } from "../contract/events.js";
import { DEFAULT_ASSEMBLY_REFS } from "../plugins/loader/index.js";
import type { PermissionRequester } from "../plugins/loader/trust.js";

export interface BuiltinThunkOptions {
  kernel: Kernel;
  /** 投影总线：observability 的桥接/环形/日志 sink 都挂它，由组合根单例下传。 */
  projection: ProjectionBus;
  /** 工作区根：core-zang 的 config/workspace 定位在其下。 */
  root: string;
  /** 测试注入的 auth.json 路径；缺省走 core-zang 的 ~/.warpcode 兜底。 */
  authFilePath?: string;
  /** config mtime 轮询间隔；测试调小。 */
  configPollIntervalMs?: number;
  /**
   * 权限询问网关：tool-meridian 的权限经（short-circuit 针）需要它完成三态决策。
   * 必填——组合根始终持有一个网关（生产 PermissionGate 或测试替身），
   * 缺件会在工具脉 thunk 构造处直接暴露，而不是等第一次工具调用才炸。
   */
  permission: PermissionRequester;
}

/** 构造内置插件的 thunk 目录；键与 loader 的 DEFAULT_ASSEMBLY_REFS 严格对齐。 */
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

  thunks.set("builtin:tool-meridian", async () => {
    const { createToolMeridianPlugin } = await import("../plugins/tool-meridian/index.js");
    // kernel 与权限网关都是宿主设施：经络替换段需要内核句柄，权限针需要询问回路。
    return createToolMeridianPlugin({ kernel: options.kernel, permission: options.permission });
  });

  thunks.set("builtin:tool-read-file", async () => {
    const { createReadFileToolPlugin } = await import("../plugins/tools/read-file/index.js");
    return createReadFileToolPlugin();
  });

  thunks.set("builtin:tool-bash", async () => {
    const { createBashToolPlugin } = await import("../plugins/tools/bash/index.js");
    return createBashToolPlugin();
  });

  thunks.set("builtin:observability", async () => {
    const { createObservabilityPlugin } = await import("../plugins/observability/index.js");
    // 观测是流外能力：kernel 供拓扑重建/错误回流，projection 供桥接与环形，root 定位日志目录。
    return createObservabilityPlugin({
      kernel: options.kernel,
      projection: options.projection,
      root: options.root,
    });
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
