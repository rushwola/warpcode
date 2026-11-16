/**
 * v2 组合根：createV2Runtime 是入口层（REPL/β3 编辑器）唯一可见面。
 *
 * 启动序列（stage §4.2，loader 是唯一宿主例外）：
 *   createKernel → 投影总线/权限网关 → 宿主直接 mount loaderPlugin
 *   → loader.loadAssembly() 单轨装配全部业务插件 → 挂指令路由表 → 返回 carrier。
 * 全程不碰 v1 runtime；v1 叶子能力只经 core-zang 窄包装进入人体。
 */
import { createKernel, Kernel, TypedEventBus } from "../kernel/index.js";
import type { Plugin } from "../kernel/index.js";
import type {
  Carrier,
} from "../contract/carrier.js";
import type {
  ProjectionBus,
  ProjectionEvents,
} from "../contract/events.js";
import type { RuntimeCommand } from "../contract/commands.js";
import { InProcessCarrier } from "./carrier-inprocess.js";
import { createBuiltinThunks } from "./default-assembly.js";
import { PermissionGate } from "./permission-gate.js";
import {
  createLoaderPlugin,
  type PluginLoaderZang,
} from "../plugins/loader/index.js";
import type { PermissionRequester } from "../plugins/loader/trust.js";
import type { TurnRunnerZang } from "../plugins/turn-runner/index.js";
import type { ConfigZang } from "../plugins/core-zang/config.js";

// 入口层可见面再导出：边界规则四只许 repl-v2 依赖本 barrel，
// 入口需要的契约类型与权限请求者接口统一从这里出，不直接暴露 v2/contract、v2/plugins 内部路径。
export type {
  ProjectionBus,
  ProjectionEvents,
  PermissionRequestedPayload,
} from "../contract/events.js";
export type { Carrier } from "../contract/carrier.js";
export type { RuntimeCommand, PermissionResponse } from "../contract/commands.js";
export type { PermissionPrompt, PermissionRequester } from "../plugins/loader/trust.js";
export type { TurnState } from "../kernel/index.js";

export interface CreateV2RuntimeOptions {
  /** 工作区根；缺省 process.cwd()。 */
  root?: string;
  /** 自定义装配清单路径；缺省 <root>/.warpcode/assembly.jsonc，缺失走内置默认人体。 */
  assemblyPath?: string;
  /** 测试专用：file 插件跳过信任询问且不写 trust.json，生产路径永不传。 */
  autoTrust?: boolean;
  /** 测试注入的 auth.json 路径。 */
  authFilePath?: string;
  /** esbuild 缓存目录覆盖。 */
  cacheDir?: string;
  /** 信任记录文件覆盖。 */
  trustFile?: string;
  /** config 脏腑轮询间隔覆盖（测试调小）。 */
  configPollIntervalMs?: number;
  /**
   * 测试接缝：整体替换内置 thunk 目录（如注入 fake llm 的测试人体）。
   * 工厂形态与生产的 createBuiltinThunks({kernel}) 同构——turn-runner 等插件
   * 需要内核句柄注入，而内核在本函数内部才创建，故把新建的 kernel 回传给工厂。
   * 生产代码不传，由 default-assembly 构造标准三件套。
   */
  builtins?: (kernel: Kernel) => Map<string, () => Promise<Plugin>>;
  /**
   * 宿主接缝：替换权限询问网关。
   * 为什么需要它：file 插件的信任询问发生在 createV2Runtime 内部的 loadAssembly 阶段，
   * 那时 carrier 尚未返回，经"投影事件 + respondPermission 指令"回路应答会错过启动期询问。
   * 两类宿主直连本接缝：① headless REPL 用 readline 实现同步交互询问；
   * ② 测试注入脚本化应答。loader 的信任状态机（allow-always 写 trust.json /
   * allow-once 仅本进程 / deny 跳过）仍是真实路径，替换的只是"怎么问人"。
   * 不传时缺省由带 5 分钟超时、走投影回路的 PermissionGate 承担（面向 β2 HTTP/WS 载体）。
   */
  permissionRequester?: PermissionRequester;
}

export interface V2Runtime {
  /** 传输中立入口：指令进、事件出。 */
  carrier: Carrier;
  /** 内核句柄；契约上标注"测试用"，场景断言与观控需要时可读。 */
  kernel: Kernel;
  /** 逆序关闭全部插件与网关；REPL 退出前必须 await。 */
  dispose(): Promise<void>;
}

/**
 * 组装并启动一个 v2 运行时。装配失败（清单语法错误、内置缺件等）以 rejection 透出，
 * 单插件失败则由 loader 投影 pluginLoadError 后继续，不阻断整体启动。
 */
export async function createV2Runtime(options: CreateV2RuntimeOptions = {}): Promise<V2Runtime> {
  const root = options.root ?? process.cwd();
  const kernel = createKernel();
  const projection: ProjectionBus = new TypedEventBus<ProjectionEvents>();
  // 生产缺省：带超时/abort 兜底的真实网关；测试可经 permissionRequester 接缝换脚本替身。
  const permissionGate = new PermissionGate(projection);
  const permission: PermissionRequester = options.permissionRequester ?? permissionGate;

  const builtins = options.builtins
    ? options.builtins(kernel)
    : createBuiltinThunks({
        kernel,
        root,
        // α3：工具脉权限针经此网关发起 tool_confirm 询问（生产即上面的 PermissionGate）。
        permission,
        ...(options.authFilePath !== undefined ? { authFilePath: options.authFilePath } : {}),
        ...(options.configPollIntervalMs !== undefined
          ? { configPollIntervalMs: options.configPollIntervalMs }
          : {}),
      });

  // 宿主级 mount：loader 是建立单轨的机制、与内核同级，这是全系统唯一绕过
  // loader 内部 mountPlugin() 的挂载点（stage §4.2 显式例外）。
  const loaderPlugin = createLoaderPlugin({
    kernel,
    projection,
    // 测试注入脚本替身时走替身；生产即真实 PermissionGate（同一 PermissionRequester 窄接口）。
    permission,
    root,
    builtins,
    ...(options.assemblyPath !== undefined ? { assemblyPath: options.assemblyPath } : {}),
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    ...(options.trustFile !== undefined ? { trustFile: options.trustFile } : {}),
    ...(options.autoTrust ? { autoTrust: true } : {}),
  });
  await kernel.mount(loaderPlugin);

  // loader 自身不参与热替换（不在装配清单里），脏腑引用启动时取一次即可；
  // turnRunner/config 等业务脏腑可被 reload 替换，路由里每次现取现快照。
  await kernel.preheat("pluginLoader");
  const loaderSnap = kernel.snapshot();
  let pluginLoader: PluginLoaderZang;
  try {
    pluginLoader = loaderSnap.zang.pluginLoader as PluginLoaderZang;
  } finally {
    loaderSnap.release();
  }

  await pluginLoader.loadAssembly();

  /**
   * 指令路由表。每条指令独立抓快照：读到的永远是当前装配版本，
   * reload 之后的新指令自然落到新脏腑，不需要重启或换 carrier。
   */
  const dispatch = async (command: RuntimeCommand): Promise<void> => {
    switch (command.kind) {
      case "sendUserMessage": {
        await kernel.preheat("turnRunner");
        const snap = kernel.snapshot();
        try {
          const runner = snap.zang.turnRunner as TurnRunnerZang;
          await runner.runTurn(command.text);
        } finally {
          snap.release();
        }
        return;
      }
      case "abortTurn": {
        // abort 要尽量轻：不 preheat（缺失说明没 turn 可中断，no-op 即可）。
        const snap = kernel.snapshot();
        try {
          const runner = snap.zang.try("turnRunner") as TurnRunnerZang | undefined;
          runner?.abortTurn();
        } finally {
          snap.release();
        }
        return;
      }
      case "respondPermission":
        permissionGate.respondCommand(command);
        return;
      case "pluginsList":
        projection.emit("pluginList", {
          requestId: command.requestId,
          // listMounted 返回 readonly 视图；事件契约是可序列化的普通数组，发射点展开拷贝。
          plugins: [...kernel.listMounted()],
        });
        return;
      case "pluginsReload":
        await pluginLoader.reload(command.name);
        return;
      case "configGet": {
        await kernel.preheat("config");
        const snap = kernel.snapshot();
        try {
          const config = snap.zang.config as ConfigZang;
          projection.emit("configResult", {
            requestId: command.requestId,
            values: config.getAll(command.namespace),
          });
        } finally {
          snap.release();
        }
        return;
      }
      case "configSet": {
        await kernel.preheat("config");
        const snap = kernel.snapshot();
        try {
          const config = snap.zang.config as ConfigZang;
          config.set(command.namespace, command.key, command.value);
        } finally {
          snap.release();
        }
        return;
      }
    }
  };

  const carrier: Carrier = new InProcessCarrier(dispatch, projection);

  return {
    carrier,
    kernel,
    async dispose() {
      // 业务插件逆序 unmount（在飞 turn 会在内核里等 flight 排空），最后卸 loader 与网关。
      await pluginLoader.disposeAll();
      await kernel.unmount(loaderPlugin);
      permissionGate.dispose();
    },
  };
}
