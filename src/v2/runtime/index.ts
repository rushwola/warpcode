/**
 * v2 组合根：createV2Runtime 是入口层（REPL/β3 编辑器）唯一可见面。
 *
 * 启动序列（stage §4.2，loader 是唯一宿主例外）：
 *   createKernel → 投影总线/权限网关 → 宿主直接 mount loaderPlugin
 *   → loader.loadAssembly() 单轨装配全部业务插件 → 挂指令路由表 → 返回 carrier。
 * 全程不碰 v1 runtime；v1 叶子能力只经 core-zang 窄包装进入人体。
 */
import { createKernel, Kernel, ServiceNotFoundError, TypedEventBus } from "../kernel/index.js";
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
import { SYNTH_PLUGIN_NAME, BindingTargetError } from "../plugins/loader/binding-synth.js";
import { BodyStore } from "../plugins/loader/body-store.js";
import type { BuiltinThunkResult } from "../plugins/loader/index.js";
import type {
  AssemblyDirectoryEntry,
  ClientArtifact,
  DraftPluginEntry,
  PluginFileContent,
  PluginFileNode,
  PluginWorkspaceZang,
  ScaffoldResult,
} from "../plugins/loader/workspace.js";
import type { BodyLibraryZang } from "../plugins/loader/body-library.js";
import type { PermissionRequester } from "../plugins/loader/trust.js";
import type { TurnRunnerZang } from "../plugins/turn-runner/index.js";
import type { ConfigZang } from "../plugins/core-zang/config.js";
import type { DebugZang } from "../plugins/observability/debug-zang.js";
import type { ReplayGapData, RingEvent } from "../plugins/observability/types.js";

// 入口层可见面再导出：边界规则四只许 repl-v2 依赖本 barrel，
// 入口需要的契约类型与权限请求者接口统一从这里出，不直接暴露 v2/contract、v2/plugins 内部路径。
export type {
  ProjectionBus,
  ProjectionEvents,
  PermissionRequestedPayload,
  LogLevel,
  TimelineSegment,
  TimelineToolRun,
} from "../contract/events.js";
// 值导出：投影事件名全量目录，server fan-out 与 node 侧测试的单一事实源
//（client 半受边界规则五 b 限制不能值导入，自带 satisfies 字面量副本）。
export { PROJECTION_EVENT_NAMES } from "../contract/events.js";
export type { Carrier } from "../contract/carrier.js";
export type { RuntimeCommand, PermissionResponse } from "../contract/commands.js";
export type { PermissionPrompt, PermissionRequester } from "../plugins/loader/trust.js";
export type { TurnState } from "../kernel/index.js";
// β3 文件面类型经 barrel 再导出：server 半受边界规则五 a 限制看不见 loader 内部，
// 只能从这里取路由依赖的形状；常量同源再导出，HTTP body 上限与脏腑 1MiB 永不漂移。
export type {
  PluginWorkspaceZang,
  AssemblyDirectoryEntry,
  DraftPluginEntry,
  PluginFileNode,
  PluginFileContent,
  ScaffoldResult,
  ClientArtifact,
} from "../plugins/loader/workspace.js";
export { MAX_PLUGIN_FILE_BYTES } from "../plugins/loader/workspace.js";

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
  /**
   * v2.1-L1 全局人体库根；缺省 ~/.warpcode/bodies。
   * 只在项目 assembly 写成 `{ "body": "name@version" }` 引用形态时才会被读取。
   */
  bodiesRoot?: string;
  /** config 脏腑轮询间隔覆盖（测试调小）。 */
  configPollIntervalMs?: number;
  /**
   * 测试接缝：整体替换内置 thunk 目录（如注入 fake llm 的测试人体）。
   * 工厂形态与生产的 createBuiltinThunks 同构——turn-runner 等插件需要内核句柄、
   * observability 需要宿主投影总线，而两者都在本函数内部才创建，故把 kernel 与
   * projection 回传给工厂。生产代码不传，由 default-assembly 构造标准七件套。
   */
  builtins?: (
    kernel: Kernel,
    projection: ProjectionBus,
  ) => Map<string, () => Promise<Plugin | BuiltinThunkResult>>;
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
  /**
   * 延迟初始装配：工厂返回前不跑 loadAssembly，改由宿主在合适时机调
   * runtime.assembleInitial()。仅 web serve 使用——HTTP/WS 必须先监听，
   * 启动期的插件信任询问才有浏览器回路可应答；否则未信任 file 插件会让
   * loadAssembly 挂在 PermissionGate 上，而网关的 5 分钟超时定时器是 unref 的，
   * 事件循环零句柄 → 进程在 server 监听前静默 exit 0（启动死锁）。
   * REPL 不传（即时装配，readline 句柄保活且能直接应答）。
   */
  deferInitialAssembly?: boolean;
}

/**
 * 环切片门面形状（WS hub 的唯一环访问面）。
 * available:false 表示观测人体缺席（合法装配形态），hub 降级为 seq:0 透传；
 * gap:true 时 oldestSeq 是现存最老帧序号，调用方必须改走快照重建。
 */
export type RingReplay =
  | { available: false }
  | {
      available: true;
      /** 环容量（来自 observability.ringSize 配置），_hello 帧原样带给客户端。 */
      ringSize: number;
      gap: boolean;
      oldestSeq?: number;
      events: RingEvent[];
    };

/**
 * β3 文件面门面（spec §6.2）：server REST 路由的唯一依赖形状。
 * 方法与脏腑同名但全部 async 化——脏腑自身是同步 FS 逻辑，门面只做转发与错误归一化，
 * 不重新实现任何路径/文件逻辑（两层锁定的内层在脏腑里，HTTP 路由是外层）。
 */
export type V2PluginWorkspace = {
  /** 装配名录（β3 偏差 5：工作室文件树的插件目录，含未挂载/禁用条目）。 */
  listAssembly(): Promise<AssemblyDirectoryEntry[]>;
  /** 有效装配名录：清单缺失时回退默认人体并标 implicit，工作室文件树用它显形内置件。 */
  listEffectiveAssembly(): Promise<AssemblyDirectoryEntry[]>;
  /** 磁盘草稿扫描（β4.0）：列出全部插件目录并标注是否已登记。 */
  listDraftPlugins(): Promise<DraftPluginEntry[]>;
  /** 登记磁盘插件进清单（β4.0 显式编排）。 */
  joinAssembly(name: string): Promise<{ ok: true }>;
  /** 移出清单但保留磁盘目录（β4.0）。 */
  leaveAssembly(name: string): Promise<{ ok: true }>;
  /** β4 画布整体保存三段（AST 写盘，段外注释保留）。 */
  saveAssembly(sections: import("../plugins/loader/workspace.js").SavedAssembly): Promise<{ ok: true }>;
  /** β4 画布回填：读原始清单三段。 */
  readAssemblyManifest(): Promise<
    import("../plugins/loader/manifest.js").AssemblyManifest
  >;
  /** β4 应用装配模板（整体替换清单）。 */
  applyTemplate(id: string): Promise<{ ok: true }>;
  listFiles(name: string): Promise<PluginFileNode[]>;
  readFile(name: string, rel: string): Promise<PluginFileContent>;
  writeFile(
    name: string,
    rel: string,
    content: string,
  ): Promise<{ path: string; bytes: number }>;
  deleteFile(name: string, rel: string): Promise<{ ok: true }>;
  scaffold(name: string, template: string): Promise<ScaffoldResult>;
  removePlugin(name: string): Promise<{ ok: true }>;
  getClientArtifact(name: string): Promise<ClientArtifact | undefined>;
};

/**
 * v2.1-L1 人体库门面（server 半可见的 async 形状）。
 * 错误经底层 BodyLibraryError/BodyStoreError/BodyPackageError 的 name 映 HTTP 状态码。
 */
export type V2BodyLibrary = {
  listBodies(): Promise<import("../plugins/loader/body-library.js").BodyLibraryEntry[]>;
  readBody(ref: string): Promise<import("../plugins/loader/body-manifest.js").BodyManifest>;
  createFromTemplate(
    templateId: string,
    identity: { name: string; version: string },
  ): Promise<import("../plugins/loader/body-store.js").StoredBody>;
  bindWorkspace(ref: string): Promise<{ ok: true; ref: string }>;
  currentBinding(): Promise<string | undefined>;
  importArchive(archive: Uint8Array): Promise<import("../plugins/loader/body-store.js").StoredBody>;
  exportArchive(ref: string): Promise<Buffer>;
  readiness(ref: string): Promise<{ missingProviders: string[] }>;
};

export interface V2Runtime {
  /** 传输中立入口：指令进、事件出。 */
  carrier: Carrier;
  /** 内核句柄；契约上标注"测试用"，场景断言与观控需要时可读。 */
  kernel: Kernel;
  /** β3 浏览器工作室文件面：loader 插件注册的第四 service key 的 async 门面。 */
  pluginWorkspace: V2PluginWorkspace;
  /** v2.1-L1 人体库门面（第五 service key：bodyLibrary）。 */
  bodyLibrary: V2BodyLibrary;
  /**
   * 环切片只读门面：供 web server 半在不触碰内核/脏腑内部路径的前提下取环形帧
   *（边界规则五 a 只许 server 依赖本 barrel）。同步方法——hub 的总线 drain 在
   * 发射调用栈内，不能 await。reload 暗窗里实例尚未构造时按"暂不可用"降级，
   * 新环 seq 从 1 重来造成的非连续由 hub 侧 _gap 协议兜底。
   */
  replayRing(afterSeq: number): RingReplay;
  /** 逆序关闭全部插件与网关；REPL 退出前必须 await。 */
  dispose(): Promise<void>;
  /**
   * 启动期装配（loadAssembly + 观测预热）。即时模式下工厂返回前已完成，调用是幂等
   * no-op；deferInitialAssembly 模式下由宿主在 HTTP 监听就位后调用，重复调用复用
   * 同一个装配 Promise，不会触发两遍 loadAssembly。
   */
  assembleInitial(): Promise<void>;
}

/**
 * 组装并启动一个 v2 运行时。装配失败（清单语法错误、内置缺件等）以 rejection 透出，
 * 单插件失败则由 loader 投影 pluginLoadError 后继续，不阻断整体启动。
 */
export async function createV2Runtime(options: CreateV2RuntimeOptions = {}): Promise<V2Runtime> {
  const root = options.root ?? process.cwd();
  const kernel = createKernel();

  // 观测脏腑事件驱动预热：logger/debug 一注册即构造，不等 loadAssembly 走完。
  // 为什么需要它：web serve 的延迟装配下，未信任 file 插件会让 loadAssembly 挂在
  // 信任门上，而原"装配完成后统一 preheat"在那之前永远跑不到——debug 未 active 时
  // locator.try 返 undefined，ws-hub 的环回放恒为 available:false，启动期事件
  // （含信任问句本身）全部不可回放，后连上的浏览器看不到信任卡。
  kernel.events.subscribe("service:registered", ({ key }) => {
    if (key !== "logger" && key !== "debug") return;
    void kernel.preheat("logger", "debug").catch((error: unknown) => {
      // logger 先于 debug 注册（同一 setup 内两次 service 调用），logger 事件触发时
      // debug 可能尚未登记：缺件是预期竞态，等 debug 自己的注册事件再试一次。
      if (error instanceof ServiceNotFoundError) return;
      kernel.events.emit("kernel:error", {
        error,
        context: "runtime:observability-preheat",
      });
    });
  });

  const projection: ProjectionBus = new TypedEventBus<ProjectionEvents>();
  // 生产缺省：带超时/abort 兜底的真实网关；测试可经 permissionRequester 接缝换脚本替身。
  const permissionGate = new PermissionGate(projection);
  const permission: PermissionRequester = options.permissionRequester ?? permissionGate;

  // v2.1-L1：引擎参数惰性桥。内置 thunk 的构造早于 loader 创建（loader 要吃 builtins），
  // 直接传 loader 会成环；这里先留一个可变槽位，loader 取得后赋值，turn 运行期才真正读取。
  let loaderForEngine: PluginLoaderZang | undefined;

  const builtins = options.builtins
    ? options.builtins(kernel, projection)
    : createBuiltinThunks({
        kernel,
        projection,
        root,
        // α3：工具脉权限针经此网关发起 tool_confirm 询问（生产即上面的 PermissionGate）。
        permission,
        // 槽位未就绪（loader 尚未取得）时返回 undefined，等价"未绑定人体"，回退 central。
        engineParams: () => loaderForEngine?.getBodyEngineParams(),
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
    // 生产缺省走 ~/.warpcode/bodies；显式给了库根（测试/多环境）才覆盖。
    ...(options.bodiesRoot !== undefined
      ? { bodyStore: new BodyStore({ bodiesRoot: options.bodiesRoot }) }
      : {}),
  });
  await kernel.mount(loaderPlugin);

  // loader 自身不参与热替换（不在装配清单里），脏腑引用启动时取一次即可；
  // turnRunner/config 等业务脏腑可被 reload 替换，路由里每次现取现快照。
  // 两个 key 同属 loader 插件，一次 preheat 同时构造，一个快照取出。
  // 三个 key 同属 loader 插件，一次 preheat 同时构造（bodyLibrary 是 v2.1-L1 新增）。
  await kernel.preheat("pluginLoader", "pluginWorkspace", "bodyLibrary");
  const loaderSnap = kernel.snapshot();
  let pluginLoader: PluginLoaderZang;
  let workspaceZang: PluginWorkspaceZang;
  let bodyLibraryZang: BodyLibraryZang;
  try {
    pluginLoader = loaderSnap.zang.pluginLoader as PluginLoaderZang;
    workspaceZang = loaderSnap.zang.pluginWorkspace as PluginWorkspaceZang;
    bodyLibraryZang = loaderSnap.zang.bodyLibrary as BodyLibraryZang;
    loaderForEngine = pluginLoader; // 此后 turn-runner 每个 turn 现取当前人体的引擎参数。
  } finally {
    loaderSnap.release();
  }

  // 文件面 async 门面：方法体只做转发，sync throw 经 async 函数自动收成 rejection，
  // server 路由按 error.name 映射状态码，不需要在路由里 try/catch 同步/异步两套。
  const pluginWorkspace: V2PluginWorkspace = {
    listAssembly: async () => workspaceZang.listAssembly(),
    listEffectiveAssembly: async () => workspaceZang.listEffectiveAssembly(),
    listDraftPlugins: async () => workspaceZang.listDraftPlugins(),
    joinAssembly: async (name) => workspaceZang.joinAssembly(name),
    leaveAssembly: async (name) => workspaceZang.leaveAssembly(name),
    saveAssembly: async (sections) => workspaceZang.saveAssembly(sections),
    readAssemblyManifest: async () => workspaceZang.readAssemblyManifest(),
    applyTemplate: async (id) => workspaceZang.applyTemplate(id),
    listFiles: async (name) => workspaceZang.listFiles(name),
    readFile: async (name, rel) => workspaceZang.readFile(name, rel),
    writeFile: async (name, rel, content) => workspaceZang.writeFile(name, rel, content),
    deleteFile: async (name, rel) => workspaceZang.deleteFile(name, rel),
    scaffold: async (name, template) => workspaceZang.scaffold(name, template),
    removePlugin: async (name) => workspaceZang.removePlugin(name),
    getClientArtifact: async (name) => workspaceZang.getClientArtifact(name),
  };

  // v2.1-L1 人体库门面：server 半只依赖 barrel，看不见 loader 内部类型。
  const bodyLibrary: V2BodyLibrary = {
    listBodies: async () => bodyLibraryZang.listBodies(),
    readBody: async (ref) => bodyLibraryZang.readBody(ref),
    createFromTemplate: async (templateId, identity) =>
      bodyLibraryZang.createFromTemplate(templateId, identity),
    bindWorkspace: async (ref) => bodyLibraryZang.bindWorkspace(ref),
    currentBinding: async () => bodyLibraryZang.currentBinding(),
    importArchive: async (archive) => bodyLibraryZang.importArchive(archive),
    exportArchive: async (ref) => bodyLibraryZang.exportArchive(ref),
    readiness: async (ref) => bodyLibraryZang.readiness(ref),
  };

  /**
   * 启动期装配闭包（loadAssembly + 观测预热），幂等且只跑一次。
   * 即时模式（REPL/测试）工厂内直接 await；延迟模式（web serve）经 runtime 方法暴露，
   * 由宿主在 HTTP/WS 监听就位后再启动——信任询问挂起期间监听 socket 本身钉住事件循环，
   * 浏览器还能经 ring 回放收到启动期 permissionRequested 帧并应答。
   */
  let initialAssembly: Promise<void> | undefined;
  function runInitialAssembly(): Promise<void> {
    if (!initialAssembly) {
      initialAssembly = (async () => {
        await pluginLoader.loadAssembly();

        // 观测脏腑启动预热：默认装配含 observability，提前构造让环形订阅从第一个 turn 起
        // 完整留痕、文件 sink 就位。自定义装配卸掉该插件时 serviceKeys 双守卫静默跳过——
        // 与 dispatch 的 debugQuery/eventsReplay 缺席分支同构，"无观测人体"是合法装配形态。
        const serviceKeys = kernel.serviceKeys();
        if (serviceKeys.includes("logger") && serviceKeys.includes("debug")) {
          await kernel.preheat("logger", "debug");
        }
      })();
    }
    return initialAssembly;
  }

  if (!options.deferInitialAssembly) {
    await runInitialAssembly();
  }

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
          // β4：合成插件 $assembly-bindings 是加载器内部机制，不进用户可见的插件名录。
          plugins: [...kernel.listMounted()].filter((m) => m.name !== SYNTH_PLUGIN_NAME),
        });
        return;
      case "pluginsReload":
        await pluginLoader.reload(command.name);
        return;
      // —— β3 生命周期写指令：与 commands.ts 的 kind 同提交，switch 无 default ——
      case "pluginsMount":
        // 失败走 carrier rejection（HTTP 映 4xx/500）；成功效果由 pluginLoaded 投影交代。
        await pluginLoader.mount(command.name);
        return;
      case "pluginsUnmount":
        await pluginLoader.unmount(command.name);
        return;
      case "pluginsBuild":
        // checkBuild 自身不抛——诊断全部收敛进 pluginBuildResult 事件按 requestId 回程。
        await pluginLoader.checkBuild(command.name, command.requestId);
        return;
      // —— β4.0 创作/编排分离：清单登记动作走文件面脏腑，不经内核挂载 ——
      case "pluginsJoin":
        await pluginWorkspace.joinAssembly(command.name);
        return;
      case "pluginsLeave":
        await pluginWorkspace.leaveAssembly(command.name);
        return;
      case "materialsQuery":
        projection.emit("materialsResult", {
          requestId: command.requestId,
          items: pluginLoader.listMaterials(),
        });
        return;
      case "assemblySave": {
        const prospective = {
          plugins: command.plugins,
          meridians: command.meridians as never,
          bindings: command.bindings as never,
        };
        // 写盘前跨引用预检：有问题整单拒绝（reject 成 4xx），绝不落一份加载即坏的清单。
        const issues = pluginLoader.validateProspective(prospective);
        if (issues.length > 0) {
          const first = issues[0];
          throw new BindingTargetError(first.path, first.code, first.message);
        }
        // 写盘（内含 parser 形状权威校验）→ 全量重装载 → 广播指纹。
        await pluginWorkspace.saveAssembly(prospective);
        await pluginLoader.reloadAssembly();
        projection.emit("assemblySaved", {
          pluginCount: command.plugins.length,
          meridianCount: command.meridians.length,
          bindingCount: command.bindings.length,
        });
        return;
      }
      case "assemblyTemplateList":
        projection.emit("templateListResult", {
          requestId: command.requestId,
          templates: [
            { id: "empty", label: "空装配（从零开始）" },
            { id: "builtin-body", label: "内置人体（默认七件套）" },
          ],
        });
        return;
      case "assemblyTemplateApply": {
        await pluginWorkspace.applyTemplate(command.template);
        await pluginLoader.reloadAssembly();
        const after = await pluginWorkspace.readAssemblyManifest();
        projection.emit("assemblySaved", {
          pluginCount: after.plugins.length,
          meridianCount: after.meridians.length,
          bindingCount: after.bindings.length,
        });
        return;
      }
      case "configNamespaces": {
        await kernel.preheat("config");
        const snap = kernel.snapshot();
        try {
          const config = snap.zang.config as ConfigZang;
          // 复用 configResult 信封：namespaces 可选字段只在本指令应答里出现。
          projection.emit("configResult", {
            requestId: command.requestId,
            values: {},
            namespaces: config.namespaces(),
          });
        } finally {
          snap.release();
        }
        return;
      }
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
      case "debugQuery": {
        // serviceKeys 守卫：观测插件可卸载，缺席时回 available:false 空信封，
        // 不抛错、不映 500——web 观测视图据此显示空态，对话视图不受影响。
        if (!kernel.serviceKeys().includes("debug")) {
          projection.emit("debugResult", {
            requestId: command.requestId,
            data: { available: false },
          });
          return;
        }
        // 守卫式预热同时承担 reload 暗窗自愈：新 record 已注册但尚未构造时，
        // 这里把它构造起来，查询不落到已退役的旧实例。
        await kernel.preheat("debug");
        const snap = kernel.snapshot();
        try {
          const debug = snap.zang.debug as DebugZang;
          projection.emit("debugResult", {
            requestId: command.requestId,
            data: debug.query(command.query, command.turnId),
          });
        } finally {
          snap.release();
        }
        return;
      }
      case "eventsReplay": {
        // 无观测人体：环不存在，静默 no-op（不发 available 信封——本指令无配对 UI 等待）。
        if (!kernel.serviceKeys().includes("debug")) return;
        await kernel.preheat("debug");
        const snap = kernel.snapshot();
        try {
          const debug = snap.zang.debug as DebugZang;
          const result = debug.replayToBus(projection, command.afterSeq);
          if (result.gap) {
            // in-process 的 gap 信号：WS 侧等价物是 _gap 控制帧；客户端收到后
            // 丢弃增量幻想，改发 debugQuery 全套快照重建。
            const data: ReplayGapData = { replayGap: true, oldestSeq: result.oldestSeq };
            projection.emit("debugResult", {
              requestId: command.requestId,
              data,
            });
          }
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
    pluginWorkspace,
    bodyLibrary,
    replayRing(afterSeq) {
      // serviceKeys 守卫：观测插件可卸载，缺席是合法装配形态，回 available:false。
      if (!kernel.serviceKeys().includes("debug")) return { available: false };
      const snap = kernel.snapshot();
      try {
        // try 而非强制读：reload 后新 record 已注册但尚未构造的暗窗里，同步 locator
        // 读取会抛 ServiceNotFound；本方法是同步门面（hub drain 在发射调用栈内），
        // 不能 preheat，按"暂不可用"降级，非连续切片由 hub 的 _gap 路径收口。
        const debug = snap.zang.try("debug") as DebugZang | undefined;
        if (!debug) return { available: false };
        const result = debug.replay(afterSeq);
        const ringSize = debug.ringCapacity();
        return result.gap
          ? {
              available: true,
              ringSize,
              gap: true,
              oldestSeq: result.oldestSeq,
              events: [],
            }
          : { available: true, ringSize, gap: false, events: result.events };
      } finally {
        snap.release();
      }
    },
    async dispose() {
      // 业务插件逆序 unmount（在飞 turn 会在内核里等 flight 排空），最后卸 loader 与网关。
      await pluginLoader.disposeAll();
      await kernel.unmount(loaderPlugin);
      permissionGate.dispose();
    },
    assembleInitial() {
      return runInitialAssembly();
    },
  };
}
