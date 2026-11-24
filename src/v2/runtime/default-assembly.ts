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
import { DEFAULT_ASSEMBLY_REFS, type BuiltinThunkResult } from "../plugins/loader/index.js";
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
  /**
   * v2.1-L1：每个 turn 现取的引擎参数（当前绑定人体的主脉名/步数/人格）。
   * 惰性回调而非 loader 引用本身——内置 thunk 的构造早于 loader 创建（loader 要吃 builtins），
   * 直接传 loader 会成环；闭包里引用稍后才赋值的 loader，运行期才真正取值，构造期无依赖。
   */
  engineParams?: () => import("../plugins/turn-runner/index.js").TurnEngineParams | undefined;
}

/** 构造内置插件的 thunk 目录；键与 loader 的 DEFAULT_ASSEMBLY_REFS 严格对齐。 */
export function createBuiltinThunks(options: BuiltinThunkOptions): Map<string, () => Promise<BuiltinThunkResult>> {
  const thunks = new Map<string, () => Promise<BuiltinThunkResult>>();

  // 每个 thunk 捕获动态 import 的模块命名空间一并回传，loader 据此让内置插件的
  // 命名原语（__warpcodePrimitive 导出）也能进素材目录；plugin 仍是默认导出。
  thunks.set("builtin:core-zang", async () => {
    const module = await import("../plugins/core-zang/index.js");
    return {
      plugin: module.createCoreZangPlugin({
        root: options.root,
        ...(options.authFilePath !== undefined ? { authFilePath: options.authFilePath } : {}),
        ...(options.configPollIntervalMs !== undefined
          ? { configPollIntervalMs: options.configPollIntervalMs }
          : {}),
      }),
      module,
    };
  });

  thunks.set("builtin:base", async () => {
    const module = await import("../plugins/base/index.js");
    return { plugin: module.createBasePlugin(), module };
  });

  thunks.set("builtin:tool-meridian", async () => {
    const module = await import("../plugins/tool-meridian/index.js");
    // kernel 与权限网关都是宿主设施：经络替换段需要内核句柄，权限针需要询问回路。
    return {
      plugin: module.createToolMeridianPlugin({
        kernel: options.kernel,
        permission: options.permission,
      }),
      module,
    };
  });

  thunks.set("builtin:tool-read-file", async () => {
    const module = await import("../plugins/tools/read-file/index.js");
    return { plugin: module.createReadFileToolPlugin(), module };
  });

  thunks.set("builtin:tool-bash", async () => {
    const module = await import("../plugins/tools/bash/index.js");
    return { plugin: module.createBashToolPlugin(), module };
  });

  thunks.set("builtin:observability", async () => {
    const module = await import("../plugins/observability/index.js");
    // 观测是流外能力：kernel 供拓扑重建/错误回流，projection 供桥接与环形，root 定位日志目录。
    return {
      plugin: module.createObservabilityPlugin({
        kernel: options.kernel,
        projection: options.projection,
        root: options.root,
      }),
      module,
    };
  });

  thunks.set("builtin:turn-runner", async () => {
    const module = await import("../plugins/turn-runner/index.js");
    // 驱动是内核的直接使用者，kernel 经闭包注入而非脏腑查找。
    return {
      plugin: module.createTurnRunnerPlugin({
        kernel: options.kernel,
        ...(options.engineParams ? { engineParams: options.engineParams } : {}),
      }),
      module,
    };
  });

  // 防御：默认清单与 thunk 键一旦漂移，启动即 loud fail，不把缺件留到运行期。
  for (const ref of DEFAULT_ASSEMBLY_REFS) {
    if (!thunks.has(ref)) throw new Error(`内置目录缺件：${ref} 没有对应 thunk`);
  }
  return thunks;
}
