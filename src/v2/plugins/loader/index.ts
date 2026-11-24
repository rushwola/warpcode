/**
 * loader 插件：α2 单轨装配的唯一宿主例外（stage §4.2）。
 *
 * 单轨原则：系统里只有一条装载路径——assembly.jsonc → 本插件 → kernel.mount。
 * loader 自己不能加载自己，由 createV2Runtime 在宿主侧直接 mount（那是全系统
 * 唯一一处绕过本文件的 mount）；除此之外，builtin 与 file 两类插件全部汇聚到
 * 本文件私有的 mountPlugin()，全系统只有这一个业务 mount 调用点、一套事件、一套错误处理。
 *
 * 它不注册任何业务能力，注册四个宿主机制件：
 * 1. projection：投影总线（业务事件，独立于内核 KernelEvents）；
 * 2. permission：权限询问网关（α2 唯一真实用户是插件信任确认，α3 PermissionGate 复用）；
 * 3. pluginLoader：装配编排脏腑（loadAssembly / reload / mount / unmount / checkBuild）；
 * 4. pluginWorkspace（β3）：浏览器工作室的受控文件面，与 pluginLoader 共享同一闭包的
 *    根目录、缓存目录与挂载态表，但不持有 TrustGate——信任写路径只此一份。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Kernel, Plugin } from "../../kernel/index.js";
import type { BuildDiagnostic, ProjectionBus } from "../../contract/events.js";
import {
  buildClientPlugin,
  buildPlugin,
  joinArtifactHash,
  normalizeBuildDiagnostics,
  type BuildArtifact,
} from "./build.js";
import {
  assertSafePluginName,
  parseAssemblyManifest,
  parsePluginManifest,
  parseRef,
  type AssemblyEntry,
  type AssemblyManifest,
  type PluginManifest,
} from "./manifest.js";
import { resolvePluginFile } from "./plugin-paths.js";
import { BodyStore } from "./body-store.js";
import { BodyReferenceError, resolveProjectBody } from "./body-reference.js";
import { projectBodyToAssembly } from "./body-project.js";
import { validateBody } from "./body-validate.js";
import { createBodyLibrary, type BodyLibraryZang } from "./body-library.js";
import type { BodyManifest, BodyPersona } from "./body-manifest.js";
import { checkBodyReadiness } from "./body-persona.js";
import { TrustGate, type PermissionRequester } from "./trust.js";
import { createPluginWorkspace, PluginNotListedError, type PluginWorkspaceZang } from "./workspace.js";
import {
  createAssemblyBindingsPlugin,
  SYNTH_PLUGIN_NAME,
  validateBindings,
  type BindingIssue,
  type ModuleNamespace,
} from "./binding-synth.js";

/**
 * β4 内置 thunk 的富返回：除 Plugin 外携带模块命名空间，让内置插件的命名原语
 * 也能进素材目录。裸 Plugin（无 module）向后兼容，语义=该内置件不贡献素材。
 */
export interface BuiltinThunkResult {
  plugin: Plugin;
  module: ModuleNamespace;
}

/** 判别富返回：带 plugin+module 两字段的是命名空间形态，其余按裸 Plugin 处理。 */
function isBuiltinThunkResult(value: Plugin | BuiltinThunkResult): value is BuiltinThunkResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "plugin" in value &&
    "module" in value
  );
}
import { collectMaterials, type MaterialEntry } from "./assembly-materials.js";

/** pluginLoader 脏腑：装配编排的外部操作面（runtime 组合根与 REPL 指令经此驱动）。 */
export interface PluginLoaderZang {
  /**
   * 读装配清单并逐个装载 enabled 插件。
   * 单插件失败只投影 pluginLoadError 后继续——一个坏插件不能阻塞整套人体装配；
   * 装配清单本身语法错误则直接抛出（清单是启动真相源，残缺时没有"继续"的合理含义）。
   */
  loadAssembly(): Promise<void>;
  /**
   * 热重载具名插件：先 unmount 旧版再重跑整条装载流水线。
   * 与 loadAssembly 不同，reload 的错误以 rejection 回传给调用方（REPL 要能提示失败），
   * 不投影 pluginLoadError，避免一次失败两路报告。
   */
  reload(name: string): Promise<void>;
  /**
   * 按名装载（β3）：从磁盘 fresh 读装配清单找材质化地址，描述符 upsert 后跑完整流水线。
   * 与 loadAssembly 的 disabled 跳过配合——启动时未装的条目也能在工作室里不重启直接 mount。
   * 错误以 rejection 回传（与 reload 同型），不投影 pluginLoadError，避免一次失败两路报告。
   */
  mount(name: string): Promise<void>;
  /**
   * 按名卸载（β3）：按对象身份 kernel.unmount，描述符保留（mounted 置 false）以便再 mount。
   * 对已处于卸载态的名字幂等成功；从未登记的名字抛错。
   */
  unmount(name: string): Promise<void>;
  /**
   * 只构建不装载（β3）：不触发信任询问、不动态 import，两半各自试构建，
   * 结果（含归一化诊断）经 pluginBuildResult 事件按 requestId 回程，供工作室排错。
   * 本方法自身不抛——所有失败都收敛进事件载荷，调用方靠 requestId 配对即可。
   */
  checkBuild(name: string, requestId: string): Promise<void>;
  /**
   * β4：只读校验 bindings 的跨引用合法性（不挂载、不投影）。
   * 返回问题数组，空数组即通过；parser 形状错误仍以 throw 形式由清单解析阶段报出。
   */
  validateAssembly(): BindingIssue[];
  /** β4 素材目录：枚举已挂载插件的命名原语，供画布素材面板拖拽。 */
  listMaterials(): import("./assembly-materials.js").MaterialEntry[];
  /** β4 画布保存前的跨引用预检，返回问题数组（空=通过）。 */
  validateProspective(manifest: AssemblyManifest): BindingIssue[];
  /**
   * v2.1-L1 当前绑定人体的引擎参数（每次现取，用户切换人体后立即生效）。
   * 未绑定人体（无清单/旧三段清单）返回 undefined，驱动据此回退 central 旧行为。
   * 只读窄视图：turn-runner 只需要主脉名、步数上限与人格，不应拿到整份人体清单。
   */
  getBodyEngineParams():
    | { primaryMeridian: string; maxSteps?: number; persona?: BodyPersona }
    | undefined;
  /**
   * v2.1-L1 凭证就绪检查：返回人体声明需要但当前环境缺失的 provider。
   * 导入人体不做这一步（导入成功 ≠ 能跑），web 在用户发起对话前据此给引导。
   */
  getBodyReadiness(): { missingProviders: string[] };
  /**
   * β4 画布保存后的全量重装载：逆序卸载当前业务插件与合成插件，再从磁盘清单
   * 重新跑 loadAssembly。file 插件 hash 不变时不重新询问信任。
   */
  reloadAssembly(): Promise<void>;
  /**
   * 关闭序列：逆序 unmount 全部经本 loader 装载的业务插件。
   * kernel.listMounted 只暴露只读诊断、不返回 Plugin 对象，而 unmount 按对象身份查表，
   * 因此逆序卸载表只能由 loader 自己留存的 mountedObjects 承担；loader 自身由宿主卸载。
   */
  disposeAll(): Promise<void>;
}

/**
 * 装配清单缺失时的内置人体 ref（runtime 的 thunk 目录按这张表建键，防两处漂移）。
 *
 * α3 起从三件套扩为六件套，β2 观测插件加入后为七件套，mount 序即依赖序：
 * core-zang（脏腑）→ base（中脉六段）→ tool-meridian（工具脉，replaceSegment 中脉 xing）
 * → 两个参考工具（挂 tool: 服务，必须晚于工具脉的注册表脏腑、早于驱动）
 * → observability（流外观测，卸掉不影响 turn 闭环）→ turn-runner（驱动，最后装）。
 * 工具脉或工具单独缺席时，loader 按清单实际 ref 装配，注册表枚举自然降级为空/缺失。
 */
export const DEFAULT_ASSEMBLY_REFS = [
  "builtin:core-zang",
  "builtin:base",
  "builtin:tool-meridian",
  "builtin:tool-read-file",
  "builtin:tool-bash",
  // β2：观测在流外，排在做功工具之后、驱动之前；卸掉它不影响 turn 闭环。
  "builtin:observability",
  "builtin:turn-runner",
] as const;

export interface LoaderDeps {
  /** 内核句柄：loader 是内核的直接使用者，显式注入而不经脏腑查找。 */
  kernel: Kernel;
  /** 宿主创建的投影总线，loader 把它注册为 projection 机制脏腑。 */
  projection: ProjectionBus;
  /** 权限询问网关；生产实现带 5 分钟超时，测试注入脚本化替身。 */
  permission: PermissionRequester;
  /** 工作区根：插件目录、装配清单、信任记录都定位在其下。 */
  root: string;
  /**
   * 内置插件目录：key 是完整 ref（"builtin:core-zang" 等），
   * value 是产出 Plugin 的 thunk（动态 import，保证 tsx 与 dist 同源解析）。
   * β4 起 thunk 可额外回 `{ plugin, module }`：module 是动态 import 的命名空间，
   * 供素材枚举识别内置插件的命名原语；裸 Plugin 返回值仍然合法（该件不贡献素材）。
   */
  builtins: Map<string, () => Promise<Plugin | BuiltinThunkResult>>;
  /** 装配清单路径；缺省 <root>/.warpcode/assembly.jsonc。 */
  assemblyPath?: string;
  /**
   * v2.1-L1 全局人体库。项目 assembly 写成 `{ "body": "name@version" }` 时据此解析；
   * 缺省 new BodyStore()（~/.warpcode/bodies），只在真的遇到引用形态时才会触碰磁盘，
   * 旧形态清单与无清单的工作区完全不受影响。
   */
  bodyStore?: BodyStore;
  /** esbuild 产物缓存目录；缺省 <root>/node_modules/.cache/warpcode-plugins。 */
  cacheDir?: string;
  /** 信任记录文件；缺省 <root>/.warpcode/plugins/trust.json。 */
  trustFile?: string;
  /**
   * 测试专用：true 时跳过信任询问且不写 trust.json。
   * 生产代码路径不允许静默信任——createV2Runtime 永不传 true，只有测试构造 loader 时使用。
   */
  autoTrust?: boolean;
}

/** 已登记插件的材质化描述：reload/mount 时据此重建同 ref 的新版本。 */
interface LoadedDescriptor {
  /** 清单里的完整 ref，投影事件原样带回。 */
  ref: string;
  kind: "builtin" | "file";
  name: string;
  /**
   * 内核里是否有活实例。false 覆盖三种"登记但未装"态：
   * 清单 disabled 跳过、reload/mount 失败后的保留地址、用户手动 unmount 之后。
   * 描述符在这些状态下都不删除——它是浏览器工作室不重启就能恢复装配的唯一地址。
   */
  mounted: boolean;
}

/** assembly.jsonc 缺失时的零配置默认人体：内置七件套，保证开箱能跑带工具的 turn。 */
const DEFAULT_ASSEMBLY: AssemblyManifest = {
  plugins: DEFAULT_ASSEMBLY_REFS.map((ref) => ({ ref })),
  meridians: [],
  bindings: [],
};

export function createLoaderPlugin(deps: LoaderDeps): Plugin {
  const { kernel, projection } = deps;
  const assemblyPath = deps.assemblyPath ?? join(deps.root, ".warpcode", "assembly.jsonc");
  // v2.1-L1：人体库实例在插件作用域稳定持有（readProject 与 bodyLibrary 共用），
  // 生产缺省 ~/.warpcode/bodies，测试经 deps 注入临时库。
  const bodyStore = deps.bodyStore ?? new BodyStore();
  const cacheDir = deps.cacheDir ?? join(deps.root, "node_modules", ".cache", "warpcode-plugins");
  const trustFile = deps.trustFile ?? join(deps.root, ".warpcode", "plugins", "trust.json");
  const trustGate = new TrustGate(trustFile);

  // name → 已装载的 Plugin 对象。unmount 按对象身份查表（α1 内核约束），必须留存引用。
  const mountedObjects = new Map<string, Plugin>();
  // name → 材质化描述，reload 靠它找回 ref 与来源。
  const descriptors = new Map<string, LoadedDescriptor>();
  /**
   * β4：name → 已 import 的模块命名空间。合成插件的 bindings 从这里取命名原语，
   * 素材枚举也读它；unmount/reload 失败时清表，避免接线指向已卸载代码。
   */
  const moduleNamespaces = new Map<string, Record<string, unknown>>();
  /** β4 合成插件（$assembly-bindings）的当前实例与指纹，未装载时为 null。 */
  let synthState: { plugin: Plugin; fingerprint: string } | null = null;
  /**
   * allow-once 的本次进程信任：name → 已批准的产物 hash。
   * 绑定 hash 而非只记 name：同进程内产物变了也要重新询问；不落盘，进程退出即失效。
   */
  const sessionTrust = new Map<string, string>();
  /**
   * 同名变更串行链（β3 起 mount/unmount/reload 共用）：对同一插件的并发变更按调用序
   * 排队，防 unmount/mount 交错。不同插件不互斥。链上存的是吞掉拒绝的 promise，
   * 避免一次失败毒化后续排队；真实拒绝经调用方拿到的 current promise 传播。
   */
  const reloadChains = new Map<string, Promise<void>>();

  /**
   * 全系统唯一的业务 mount 汇聚点（loader 自身的宿主级 mount 除外）。
   * 重复名、内核 mount 失败都从这里抛出，由上层决定是投影跳过还是 rejection。
   * clientPayload 仅双半 file 插件携带：client 半不进内核，只随 pluginLoaded 透传给浏览器。
   */
  async function mountPlugin(
    plugin: Plugin,
    descriptor: LoadedDescriptor,
    clientPayload: { client?: { entry: string; artifactHash: string } } = {},
  ): Promise<void> {
    if (mountedObjects.has(descriptor.name)) {
      throw new Error(`插件 "${descriptor.name}" 已装载，重复装载被拒绝（请先 unmount/reload）`);
    }
    // kernel.mount 会把 setup 异常包成 PluginMountError（cause 是原始错误），原样上抛。
    await kernel.mount(plugin);
    mountedObjects.set(descriptor.name, plugin);
    descriptors.set(descriptor.name, { ...descriptor, mounted: true });
    projection.emit("pluginLoaded", {
      name: descriptor.name,
      ref: descriptor.ref,
      ...clientPayload,
    });
  }

  /** 内置来源：查 thunk 表动态取 Plugin 对象，不经过构建与信任（随 npm 包同信任域）。 */
  async function materializeBuiltin(ref: string, name: string): Promise<void> {
    const thunk = deps.builtins.get(ref);
    if (!thunk) {
      throw new Error(`未知内置插件 "${ref}"；内置目录仅注册了 [${[...deps.builtins.keys()].join(", ")}]`);
    }
    const result = await thunk();
    // β4：富返回带命名空间则缓存进素材表；裸 Plugin（旧 thunk/测试替身）只挂载。
    if (isBuiltinThunkResult(result)) {
      moduleNamespaces.set(name, result.module);
      await mountPlugin(result.plugin, { ref, kind: "builtin", name, mounted: false });
    } else {
      await mountPlugin(result, { ref, kind: "builtin", name, mounted: false });
    }
  }

  /** 校验动态 import 回来的模块确实是 α1 Plugin 形状；manifest 名与导出名不一致 loud fail。 */
  function assertPluginShape(module: unknown, manifestName: string): Plugin {
    if (typeof module !== "object" || module === null || !("default" in module)) {
      throw new Error(`插件 "${manifestName}" 缺少 default export（契约：default-export 一个 Plugin 对象）`);
    }
    const candidate = (module as { default: unknown }).default;
    if (typeof candidate !== "object" || candidate === null) {
      throw new Error(`插件 "${manifestName}" 的 default export 必须是对象`);
    }
    const record = candidate as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.length === 0) {
      throw new Error(`插件 "${manifestName}" 的 default export 缺少字符串 name 字段`);
    }
    if (typeof record.setup !== "function") {
      throw new Error(`插件 "${manifestName}" 的 default export 缺少 setup 函数`);
    }
    if (record.name !== manifestName) {
      // 防张冠李戴：目录名/plugin.json 与代码自报名字不一致时，信任记录与投影事件都会错位。
      throw new Error(
        `插件名不一致：plugin.json 声明 "${manifestName}"，default export 自报 "${record.name as string}"`,
      );
    }
    return record as unknown as Plugin;
  }

  /**
   * 信任决策：返回 true 表示允许本次 mount，false 表示拒绝（调用方跳过且不 mount）。
   * 三层短路：autoTrust（测试）→ trust.json 持久信任 → 本进程 allow-once → 交互询问。
   */
  async function decideTrust(name: string, artifactHash: string): Promise<boolean> {
    if (deps.autoTrust === true) {
      // 显式测试替身：不询问、不写盘。注释留痕以防生产路径误接静默信任。
      return true;
    }
    if (trustGate.isTrusted(name, artifactHash)) return true;
    if (sessionTrust.get(name) === artifactHash) return true;

    // α3 起 prompt 是判别联合：loader 固定走 plugin_trust 成员，工具确认由权限针另走 tool_confirm。
    const response = await deps.permission.request({
      kind: "plugin_trust",
      plugin: name,
      hash: artifactHash,
    });
    if (response === "allow-always") {
      trustGate.recordTrust(name, artifactHash);
      return true;
    }
    if (response === "allow-once") {
      sessionTrust.set(name, artifactHash);
      return true;
    }
    // deny：投影留痕后跳过，不抛错——拒绝是正常用户决策，不是装配故障。
    projection.emit("pluginTrustDenied", {
      name,
      message: `用户拒绝信任插件 "${name}"（产物 hash ${artifactHash.slice(0, 12)}…），本次装配跳过`,
    });
    return false;
  }

  /** file 来源完整流水线：清单 → 双半构建 → 联合信任 → 动态 import → 形状校验 → 汇聚 mount。 */
  async function materializeFile(ref: string, name: string): Promise<void> {
    assertSafePluginName(name, "assembly ref");
    const pluginsRoot = activePluginsRoot();
    // 空串定位插件目录本身：顺带完成名字白名单 + 目录 symlink 两段锁定。
    const pluginDir = resolvePluginFile(pluginsRoot, name, "");
    const manifestPath = join(pluginDir, "plugin.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`file 插件 "${name}" 缺少清单：${manifestPath} 不存在`);
    }
    const manifest = parsePluginManifest(readFileSync(manifestPath, "utf8"));

    // 先构建再谈信任：信任绑定的是"实际执行的产物"hash，附属文件改动会经 bundle 传导到 hash。
    // manifest 里的入口路径同样过两段锁定——补 α2 未校验面：清单本身也可能写穿越串。
    let hostArtifact: BuildArtifact;
    try {
      const hostEntry = resolvePluginFile(pluginsRoot, name, manifest.entry ?? "index.ts");
      hostArtifact = await buildPlugin({ name, entry: hostEntry, cacheDir });
    } catch (error) {
      throw toPluginBuildError(error, pluginDir, "host");
    }

    // client 半（β3）：清单声明 clientEntry 才构建，browser 平台默认全打包。
    // 任一半失败都中断装载——信任询问只对"两半都构建成功"的联合产物发起，没有半成品信任。
    let clientArtifact: BuildArtifact | undefined;
    if (manifest.clientEntry !== undefined) {
      try {
        const clientEntry = resolvePluginFile(pluginsRoot, name, manifest.clientEntry);
        clientArtifact = await buildClientPlugin({ name, entry: clientEntry, cacheDir });
      } catch (error) {
        throw toPluginBuildError(error, pluginDir, "client");
      }
    }

    // 联合 hash：host-only 分支与 α2 单产物字节恒等（trust.json 零迁移）；
    // 双半时两半任一变化都会漂移，信任记录绑定的是实际执行的两份代码。
    const artifactHash = joinArtifactHash(hostArtifact.outfile, clientArtifact?.outfile);

    const allowed = await decideTrust(manifest.name, artifactHash);
    if (!allowed) return;

    // outfile 带 mtime → 每次构建是新 file:// URL，天然绕开 ESM 模块缓存，无需 loader hook。
    const moduleUrl = pathToFileURL(hostArtifact.outfile).href;
    const imported = await import(moduleUrl);
    // β4：缓存模块命名空间供合成插件的 bindings 与素材枚举取命名原语。
    moduleNamespaces.set(manifest.name, imported);
    const plugin = assertPluginShape(imported, manifest.name);
    // client 半不进内核：只把入口相对路径与联合 hash 随事件透传，浏览器侧自行决定挂不挂 iframe。
    const clientPayload =
      clientArtifact !== undefined && manifest.clientEntry !== undefined
        ? { client: { entry: manifest.clientEntry, artifactHash } }
        : {};
    await mountPlugin(plugin, { ref, kind: "file", name, mounted: false }, clientPayload);
  }

  /** 单条装配条目的材质化；builtin/file 两路在此分流、在 mountPlugin 汇聚。 */
  async function loadEntry(entry: AssemblyEntry): Promise<void> {
    const { kind, name } = parseRef(entry.ref, "assembly.jsonc.plugins[].ref");
    if (kind === "builtin") {
      await materializeBuiltin(entry.ref, name);
    } else {
      await materializeFile(entry.ref, name);
    }
  }

  /** reload 的重装载部分：按描述符重跑对应来源的整条流水线（file 会重新构建+信任判定）。 */
  async function remount(descriptor: LoadedDescriptor): Promise<void> {
    if (descriptor.kind === "builtin") {
      await materializeBuiltin(descriptor.ref, descriptor.name);
    } else {
      await materializeFile(descriptor.ref, descriptor.name);
    }
  }

  /**
   * 实际 reload 动作。α2 不写排队层：直接 unmount/mount，在飞 turn 由 α1 的 turn 安全
   * 热替换兜底——旧快照持有旧版本跑完、flight 排空后旧实例才 dispose（stage §5.4/§12.4）。
   * 若实测出现半装配可读性问题，再补 flight 归零排队层，不提前设计。
   */
  async function doReload(name: string): Promise<void> {
    const descriptor = descriptors.get(name);
    if (!descriptor) {
      // 真正的未知插件：从未经本 loader 登记，没有可重跑的材质化地址。
      throw new Error(`插件 "${name}" 未装载且 loader 无登记地址，无法 reload（已登记：[${[...descriptors.keys()].join(", ")}]）`);
    }
    const oldPlugin = mountedObjects.get(name);

    if (oldPlugin) {
      // 活实例存在才走 unmount；上一次 reload 失败后插件处于"已卸载、地址保留"态，
      // mountedObjects 里没有对象，重试直接进 remount——不能再按未装载拒绝，
      // 否则修正代码后唯一恢复手段变成重启进程（dogfood 实测的缺陷）。
      mountedObjects.delete(name);
      const current = descriptors.get(name);
      if (current) descriptors.set(name, { ...current, mounted: false });
      await kernel.unmount(oldPlugin);
      projection.emit("pluginUnloaded", { name, ref: descriptor.ref });
    }

    // 关键：descriptor（ref/来源/名字）是重跑材质化流水线的唯一地址，必须保留到
    // remount 成功之后。remount 失败（esbuild 构建错、形状校验失败、信任 deny）时
    // 插件保持"内核不可见但 loader 仍登记"态：listMounted 查不到，同名 reload 可重试。
    // 重跑流水线：file 插件产物 hash 变了会重新走信任询问；被 deny 则插件保持卸载态，
    // 调用方不报错、pluginTrustDenied 事件如实交代去向。
    try {
      await remount(descriptor);
    } catch (error) {
      // remount 失败（构建错/信任 deny）：插件已卸载，旧命名空间必须失效，
      // 否则合成接线会继续引用一份内核里已不存在的代码。
      moduleNamespaces.delete(name);
      // 与 loadAssembly 同源的单行诊断文案（PluginBuildError 的 message 已是归一化结果）；
      // cause 保留原始故障供日志与调试，REPL describeError 零改即可展示同一文本。
      throw new Error(formatLoadError(error), { cause: error });
    }
  }

  /**
   * β3 mount 的实际动作：以磁盘最新装配清单为准 upsert 描述符，再跑材质化流水线。
   * 工作室在浏览器里写文件、改清单后不重启就能 mount，因此这里刻意不吃启动期快照。
   */
  async function doMount(name: string): Promise<void> {
    if (mountedObjects.has(name)) {
      // 与 mountPlugin 的重名报错同文案，两路入口给调用方同一个线索。
      throw new Error(`插件 "${name}" 已装载，重复装载被拒绝（请先 unmount/reload）`);
    }

    let descriptor = descriptors.get(name);
    const assembly = readAssembly();
    for (const entry of assembly.plugins) {
      let parsed;
      try {
        parsed = parseRef(entry.ref, "assembly.jsonc.plugins[].ref");
      } catch {
        // 清单里的坏兄弟条目归 loadAssembly 报错；mount 按名字找自己的条目，不被邻居拖累。
        continue;
      }
      if (parsed.name === name) {
        descriptor = { ref: entry.ref, kind: parsed.kind, name, mounted: false };
        descriptors.set(name, descriptor);
        break;
      }
    }
    if (!descriptor) {
      // β4.0：mount 前置收紧为"先登记"。未登记插件需先走 joinAssembly（加入清单）。
      throw new PluginNotListedError(
        `插件 "${name}" 未登记进装配清单，无法 mount；请先「加入装配」（已登记：[${[...descriptors.keys()].join(", ")}]）`,
      );
    }
    await remount(descriptor);
  }

  /** β3 unmount 的实际动作：身份查表卸载、描述符保留，对"已卸载态"幂等成功。 */
  async function doUnmount(name: string): Promise<void> {
    const descriptor = descriptors.get(name);
    if (!descriptor) {
      throw new Error(
        `插件 "${name}" 未经 loader 登记，无法 unmount（已登记：[${[...descriptors.keys()].join(", ")}]）`,
      );
    }
    const plugin = mountedObjects.get(name);
    if (!plugin) {
      // 已处于卸载态（disabled/失败保留/已卸载）：幂等返回，UI 按钮重试不会二次报错。
      return;
    }
    mountedObjects.delete(name);
    const current = descriptors.get(name);
    if (current) descriptors.set(name, { ...current, mounted: false });
    moduleNamespaces.delete(name); // β4：命名空间随卸载失效，合成接线不能再引用它。
    await kernel.unmount(plugin);
    projection.emit("pluginUnloaded", { name, ref: descriptor.ref });
  }

  /**
   * β4 合成插件对账：按当前清单与挂载态决定 $assembly-bindings 的装卸。
   * 指纹含 meridians/bindings/已挂载插件名，任一变化才重建，纯查询快速返回。
   * 走 per-name 变更链（与业务插件同名队列机制），并发对账自动串行。
   */
  async function reconcileSynth(): Promise<void> {
    const manifest = readAssembly();
    const fingerprint = JSON.stringify({
      meridians: manifest.meridians,
      bindings: manifest.bindings,
      mounted: [...mountedObjects.keys()].sort(),
    });
    if (synthState && synthState.fingerprint === fingerprint) return;
    if (synthState) {
      // 一个 EffectScope 托管合成插件的全部经络/针/脏腑，单次 unmount 全撤。
      await kernel.unmount(synthState.plugin);
      synthState = null;
    }
    const hasWiring = manifest.meridians.length > 0 || manifest.bindings.length > 0;
    if (!hasWiring) return;

    const listedEnabled = new Set(
      manifest.plugins
        .filter((entry) => entry.enabled !== false)
        .map((entry) => {
          try {
            return parseRef(entry.ref, "assembly.jsonc.plugins[].ref").name;
          } catch {
            return "";
          }
        })
        .filter(Boolean),
    );
    const synth = createAssemblyBindingsPlugin({
      kernel,
      namespaces: moduleNamespaces,
      listedEnabled,
      manifest,
      onBindingError: (issue) => {
        // 单条接线失败不拖垮其余：与单插件失败同纪律，投影后继续。
        projection.emit("pluginLoadError", {
          name: SYNTH_PLUGIN_NAME,
          message: `${issue.path} [${issue.code}]：${issue.message}`,
        });
      },
    });
    await kernel.mount(synth);
    synthState = { plugin: synth, fingerprint };
  }

  /**
   * β3 只构建不装载：两半独立试构建、错误互不短路，让工作室一轮看全所有诊断。
   * 任何失败都收敛进 pluginBuildResult 事件而不是 rejection——调用方只等 requestId 配对。
   */
  async function doCheckBuild(name: string, requestId: string): Promise<void> {
    const emitResult = (
      ok: boolean,
      diagnostics: BuildDiagnostic[],
      targets: Array<"host" | "client">,
      outfiles: { host?: string; client?: string },
    ): void => {
      projection.emit("pluginBuildResult", {
        requestId,
        name,
        ok,
        diagnostics,
        targets,
        // 只有全绿才报字节数，失败时没有可展示的完整产物。
        ...(ok && outfiles.host !== undefined
          ? {
              bundleBytes: {
                host: statSync(outfiles.host).size,
                ...(outfiles.client !== undefined
                  ? { client: statSync(outfiles.client).size }
                  : {}),
              },
            }
          : {}),
      });
    };

    try {
      assertSafePluginName(name, "plugin name");
      const pluginsRoot = activePluginsRoot();
      const manifestPath = join(pluginsRoot, name, "plugin.json");
      if (!existsSync(manifestPath)) {
        emitResult(
          false,
          [
            {
              file: "",
              line: 0,
              column: 0,
              text: `file 插件 "${name}" 缺少清单：plugin.json 不存在`,
              target: "host",
            },
          ],
          [],
          {},
        );
        return;
      }

      let manifest: PluginManifest;
      try {
        manifest = parsePluginManifest(readFileSync(manifestPath, "utf8"));
      } catch (error) {
        emitResult(
          false,
          [
            {
              file: "plugin.json",
              line: 0,
              column: 0,
              text: error instanceof Error ? error.message : String(error),
              target: "host",
            },
          ],
          [],
          {},
        );
        return;
      }

      const pluginDir = join(pluginsRoot, name);
      const diagnostics: BuildDiagnostic[] = [];
      const targets: Array<"host" | "client"> = [];
      const outfiles: { host?: string; client?: string } = {};

      try {
        const hostEntry = resolvePluginFile(pluginsRoot, name, manifest.entry ?? "index.ts");
        const hostArtifact = await buildPlugin({ name, entry: hostEntry, cacheDir });
        outfiles.host = hostArtifact.outfile;
        targets.push("host");
      } catch (error) {
        diagnostics.push(...normalizeBuildDiagnostics(error, pluginDir, "host"));
      }

      if (manifest.clientEntry !== undefined) {
        try {
          const clientEntry = resolvePluginFile(pluginsRoot, name, manifest.clientEntry);
          const clientArtifact = await buildClientPlugin({ name, entry: clientEntry, cacheDir });
          outfiles.client = clientArtifact.outfile;
          targets.push("client");
        } catch (error) {
          diagnostics.push(...normalizeBuildDiagnostics(error, pluginDir, "client"));
        }
      }

      emitResult(diagnostics.length === 0, diagnostics, targets, outfiles);
    } catch (error) {
      // 兜底：名字非法、路径穿越等在构建之前就抛出的错误，仍按 requestId 回程，不留悬挂等待。
      emitResult(
        false,
        [
          {
            file: "",
            line: 0,
            column: 0,
            text: error instanceof Error ? error.message : String(error),
            target: "host",
          },
        ],
        [],
        {},
      );
    }
  }

  /**
   * 同名变更的统一排队入口：mount/unmount/reload 共用一条 per-name 链，
   * 保证同一插件的状态变更严格按调用序串行，不同插件之间不互斥。
   */
  function chainByName(name: string, action: () => Promise<void>): Promise<void> {
    const previous = reloadChains.get(name) ?? Promise.resolve();
    const current = previous.then(action);
    // 入链的版本吞掉拒绝：链只负责串行化，不负责传播错误；
    // 返回给调用方的 current 保留原始 rejection。
    const swallowed = current.catch(() => {});
    reloadChains.set(name, swallowed);
    return current.finally(() => {
      // 只清理自己这一环：期间若有更新的动作入链，map 里已不是 swallowed，不能删。
      if (reloadChains.get(name) === swallowed) reloadChains.delete(name);
    });
  }

  const loader: PluginLoaderZang = {
    async loadAssembly() {
      const manifest = readAssembly();
      for (const entry of manifest.plugins) {
        // 先尽力解析名字，让失败事件能带上 name；ref 本身非法时 name 缺省（契约允许）。
        let name: string | undefined;
        try {
          const parsed = parseRef(entry.ref, "assembly.jsonc.plugins[].ref");
          name = parsed.name;
          // β3：全条目先登记再跳过 disabled——描述符是 mount 指令的材质化地址，
          // 登记不改变运行态（mounted 保留既有值，启动期必然是 false）。
          const existing = descriptors.get(name);
          descriptors.set(name, {
            ref: entry.ref,
            kind: parsed.kind,
            name,
            mounted: existing?.mounted ?? false,
          });
          if (entry.enabled === false) continue; // 清单存在但本次装配跳过，不产生任何事件。
          await loadEntry(entry);
        } catch (error) {
          projection.emit("pluginLoadError", {
            ...(name !== undefined ? { name } : {}),
            message: formatLoadError(error),
            // 构建类失败带结构化诊断，工作室可直接跳位；其他失败不带该可选字段。
            ...(error instanceof PluginBuildError ? { diagnostics: error.diagnostics } : {}),
          });
        }
      }
      // β4：普通插件全部材质化后再对账合成插件，保证 bindings 引用的模块已在命名空间表。
      await chainByName(SYNTH_PLUGIN_NAME, () => reconcileSynth());
    },

    reload(name) {
      return chainByName(name, async () => {
        await doReload(name);
        // 重跑可能换了模块（新 hash/新命名导出），合成接线随之重建。
        await chainByName(SYNTH_PLUGIN_NAME, () => reconcileSynth());
      });
    },

    mount(name) {
      return chainByName(name, async () => {
        await doMount(name);
        await chainByName(SYNTH_PLUGIN_NAME, () => reconcileSynth());
      });
    },

    unmount(name) {
      return chainByName(name, async () => {
        await doUnmount(name);
        await chainByName(SYNTH_PLUGIN_NAME, () => reconcileSynth());
      });
    },

    checkBuild(name, requestId) {
      // 只读探测不改挂载态，不进 per-name 变更链；mtime 缓存文件名天然隔离并发构建。
      return doCheckBuild(name, requestId);
    },

    validateAssembly() {
      const manifest = readAssembly();
      const listedEnabled = new Set(
        manifest.plugins
          .filter((entry) => entry.enabled !== false)
          .map((entry) => {
            try {
              return parseRef(entry.ref, "assembly.jsonc.plugins[].ref").name;
            } catch {
              return "";
            }
          })
          .filter(Boolean),
      );
      return validateBindings(manifest, {
        kernel,
        namespaces: moduleNamespaces,
        listedEnabled,
        meridians: manifest.meridians,
      });
    },

    listMaterials(): MaterialEntry[] {
      return collectMaterials(readAssembly(), moduleNamespaces);
    },

    /**
     * 画布保存前的跨引用预检（β4）：对"将要写入"的清单跑 validateBindings，
     * 用当前已挂载模块的命名空间。有问题即抛 BindingTargetError，调用方整单拒绝、
     * 不写盘——保证 assemblySave 不会落一份加载即报错的清单。
     */
    getBodyEngineParams() {
      // 现取现算：readProject 对引用形态会 validateBody，坏人体在这里同样 loud fail，
      // 不会让 turn 带着一份不自洽的主脉去跑。
      const body = readProject().body;
      if (!body) return undefined;
      return {
        primaryMeridian: body.manifest.primaryMeridian,
        ...(body.manifest.maxSteps !== undefined ? { maxSteps: body.manifest.maxSteps } : {}),
        ...(body.manifest.persona !== undefined ? { persona: body.manifest.persona } : {}),
      };
    },

    getBodyReadiness() {
      const body = readProject().body;
      if (!body) return { missingProviders: [] };
      // 经内核快照读 credentials：loader 不持有脏腑引用，与 turn 内的定位方式同源。
      const snap = kernel.snapshot();
      try {
        const credentials = snap.zang.try("credentials") as
          | { getApiKey(id: string): string | undefined }
          | undefined;
        const readiness = checkBodyReadiness(body.manifest, (id) =>
          Boolean(credentials?.getApiKey(id)),
        );
        return { missingProviders: readiness.missingProviders };
      } finally {
        snap.release();
      }
    },

    validateProspective(manifest: AssemblyManifest): BindingIssue[] {
      const listedEnabled = new Set(
        manifest.plugins
          .filter((entry) => entry.enabled !== false)
          .map((entry) => {
            try {
              return parseRef(entry.ref, "assembly.jsonc.plugins[].ref").name;
            } catch {
              return "";
            }
          })
          .filter(Boolean),
      );
      return validateBindings(manifest, {
        kernel,
        namespaces: moduleNamespaces,
        listedEnabled,
        meridians: manifest.meridians,
      });
    },

    async reloadAssembly() {
      // 全量替换语义：先拆干净（合成插件在 disposeAll 内最先卸载），再按新清单重跑。
      await loader.disposeAll();
      await loader.loadAssembly();
    },

    async disposeAll() {
      // 合成插件先拆：它消费业务插件的 handler，消费者必须先于提供者卸载。
      if (synthState) {
        await kernel.unmount(synthState.plugin);
        synthState = null;
      }
      // mount 序的逆序 = 依赖者先拆、被依赖者后拆（EffectScope 内部也按逆序撤注册）。
      for (const [name, plugin] of [...mountedObjects.entries()].reverse()) {
        const descriptor = descriptors.get(name);
        // 在飞 turn 持有快照句柄时，unmount 会在内核里挂起到 flight 排空——关闭语义正确：
        // dispose 本来就该等所有飞行中的执行落定。错误不吞，交给宿主决定退出码。
        await kernel.unmount(plugin);
        projection.emit("pluginUnloaded", { name, ref: descriptor?.ref ?? name });
      }
      mountedObjects.clear();
      descriptors.clear();
      moduleNamespaces.clear();
      reloadChains.clear();
      sessionTrust.clear();
    },
  };

  /** 项目装配的解析结果：投影后的装配清单 + 绑定的人体（若是引用形态）。 */
  interface ProjectAssembly {
    manifest: AssemblyManifest;
    /** 引用形态才有：人体引用串与完整清单，供插件根切换、写保护与引擎参数读取。 */
    body?: { ref: string; manifest: BodyManifest };
  }

  /**
   * 读项目装配的单一漏斗（v2.1-L1）：三种形态在此归一，下游流水线只认 AssemblyManifest。
   * - 无清单文件 → 默认装配（隐式七件套；阶段 8 废除，届时这里改为"需先选人体"）；
   * - 引用形态 { "body": "name@version" } → 全局库取人体、validateBody 校验、投影成装配；
   * - 旧完整三段清单 → v2.0 原路径，行为零变化。
   * 引用解析/校验失败一律抛 BodyReferenceError（带 JSON path），绝不静默回退默认人体。
   */
  function readProject(): ProjectAssembly {
    if (!existsSync(assemblyPath)) return { manifest: DEFAULT_ASSEMBLY };
    const text = readFileSync(assemblyPath, "utf8");
    const resolved = resolveProjectBody(text, bodyStore);
    if (resolved.kind === "legacy") {
      // 刻意不传 sourceLabel：readProject 同时服务 loader 启动与文件面名录，后者的错误
      // 会经 HTTP 500 信封离进程，默认的相对名 "assembly.jsonc" 才不泄漏磁盘绝对路径
      // （spec §4.2 错误体纪律，由 workspace.test 的"消息不带磁盘绝对路径"锁定）。
      return { manifest: parseAssemblyManifest(text) };
    }
    const issues = validateBody(resolved.manifest);
    if (issues.length > 0) {
      const detail = issues.map((issue) => `${issue.path} [${issue.code}]：${issue.message}`);
      throw new BodyReferenceError("invalid_body", `人体清单校验失败：\n  - ${detail.join("\n  - ")}`);
    }
    const ref = `${resolved.manifest.name}@${resolved.manifest.version}`;
    return {
      manifest: projectBodyToAssembly(resolved.manifest),
      body: { ref, manifest: resolved.manifest },
    };
  }

  /** 读装配清单；文件缺失回退默认人体，语法/形状错误直接抛（见 loadAssembly 注释）。 */
  function readAssembly(): AssemblyManifest {
    return readProject().manifest;
  }

  /**
   * 当前生效的 file 插件根：绑定人体时是该人体自带的 plugins/，否则是工作区 .warpcode/plugins/。
   * 每次现取而非启动时固定——用户切换绑定的人体后，materialize/构建/文件面必须立刻跟随。
   */
  function activePluginsRoot(): string {
    const body = readProject().body;
    if (body) return join(bodyStore.resolve(body.ref).directory, "plugins");
    return join(deps.root, ".warpcode", "plugins");
  }

  // β3 文件面脏腑：与 loader 同插件、共享 root/cacheDir/assemblyPath 三个闭包路径。
  // 挂载态以回调形式注入（查 mountedObjects 表），workspace 因此不持有也无法改动装载状态。
  const workspace: PluginWorkspaceZang = createPluginWorkspace({
    root: deps.root,
    cacheDir,
    assemblyPath,
    pluginsRoot: activePluginsRoot,
    boundBody: () => readProject().body?.ref,
    isMounted: (name) => mountedObjects.has(name),
    // 有效装配真相单点：readAssembly 的"无清单回退默认人体"规则不允许在
    // workspace 里复制第二份；implicit 即"磁盘上没有清单文件"这一事实。
    readEffectiveAssembly: () => ({
      manifest: readAssembly(),
      implicit: !existsSync(assemblyPath),
    }),
  });

  // v2.1-L1 人体库：全局人体生命周期门面。凭证查询经内核快照现取，
  // core-zang 未挂载（如纯 loader 单测）时按"无凭证"处理，不抛错。
  const bodyLibrary = createBodyLibrary({
    bodyStore,
    assemblyPath,
    hasCredential: (providerId) => {
      const snap = kernel.snapshot();
      try {
        const credentials = snap.zang.try("credentials") as
          | { getApiKey(id: string): string | undefined }
          | undefined;
        return Boolean(credentials?.getApiKey(providerId));
      } finally {
        snap.release();
      }
    },
  });

  return {
    name: "plugin-loader",
    setup(ctx) {
      // 两个宿主机制件。它们是建立单轨与交互契约的机制，不含 agent 业务。
      ctx.service("projection", () => projection);
      ctx.service("permission", () => deps.permission);
      // 编排脏腑：无 inject，运行期经闭包直接持有 kernel 与各路径。
      ctx.service("pluginLoader", () => loader);
      // β3 浏览器工作室的文件面：CRUD/脚手架/删除/构件查询，内层自带路径两段锁定。
      ctx.service("pluginWorkspace", () => workspace);
      // v2.1-L1 人体库：列表/新建/绑定/导入导出/就绪检查。
      ctx.service("bodyLibrary", () => bodyLibrary);
    },
  };
}

/**
 * 构建类装载失败（β3）：在 esbuild BuildFailure 抛出点就归一化为结构化诊断，
 * 让 loadAssembly 的 pluginLoadError 事件与 reload/mount 的 rejection 同源——
 * 全系统只有 normalizeBuildDiagnostics 一个 esbuild 错误解析点。
 */
class PluginBuildError extends Error {
  readonly diagnostics: BuildDiagnostic[];

  constructor(diagnostics: BuildDiagnostic[], cause: unknown) {
    super(formatDiagnosticText(diagnostics));
    this.name = "PluginBuildError";
    this.cause = cause;
    this.diagnostics = diagnostics;
  }
}

/** 把归一化诊断拼成单行文本：有定位给 file:line:column 前缀，无定位只留文本。 */
function formatDiagnosticText(diagnostics: BuildDiagnostic[]): string {
  return diagnostics
    .map((d) => {
      const loc = d.file !== "" || d.line > 0 ? `${d.file}:${d.line}:${d.column}: ` : "";
      return `${loc}${d.text}`;
    })
    .join("; ");
}

/** 构建失败的统一包装点：target 标签由调用方按 host/client 两半分别传入。 */
function toPluginBuildError(
  error: unknown,
  pluginDir: string,
  target: "host" | "client",
): PluginBuildError {
  return new PluginBuildError(normalizeBuildDiagnostics(error, pluginDir, target), error);
}

/**
 * 把装载失败统一成可展示文本。β3 起构建错误已在抛出点包成 PluginBuildError
 * （message 即归一化单行诊断），这里退化为 Error 的薄包装，
 * 非 Error 值做 String 兜底，保证投影消息永远是字符串。
 */
function formatLoadError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
