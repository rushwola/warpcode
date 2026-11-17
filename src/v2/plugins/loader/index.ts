/**
 * loader 插件：α2 单轨装配的唯一宿主例外（stage §4.2）。
 *
 * 单轨原则：系统里只有一条装载路径——assembly.jsonc → 本插件 → kernel.mount。
 * loader 自己不能加载自己，由 createV2Runtime 在宿主侧直接 mount（那是全系统
 * 唯一一处绕过本文件的 mount）；除此之外，builtin 与 file 两类插件全部汇聚到
 * 本文件私有的 mountPlugin()，全系统只有这一个业务 mount 调用点、一套事件、一套错误处理。
 *
 * 它不注册任何业务能力，只注册两个宿主机制件：
 * 1. projection：投影总线（业务事件，独立于内核 KernelEvents）；
 * 2. permission：权限询问网关（α2 唯一真实用户是插件信任确认，α3 PermissionGate 复用）。
 * 真正的编排能力放在 pluginLoader 脏腑：loadAssembly / reload。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Kernel, Plugin } from "../../kernel/index.js";
import type { ProjectionBus } from "../../contract/events.js";
import { buildPlugin } from "./build.js";
import {
  assertSafePluginName,
  parseAssemblyManifest,
  parsePluginManifest,
  parseRef,
  type AssemblyEntry,
  type AssemblyManifest,
} from "./manifest.js";
import { TrustGate, type PermissionRequester } from "./trust.js";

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
   * 关闭序列：逆序 unmount 全部经本 loader 装载的业务插件。
   * kernel.listMounted 只暴露只读诊断、不返回 Plugin 对象，而 unmount 按对象身份查表，
   * 因此逆序卸载表只能由 loader 自己留存的 mountedObjects 承担；loader 自身由宿主卸载。
   */
  disposeAll(): Promise<void>;
}

/**
 * 装配清单缺失时的内置人体 ref（runtime 的 thunk 目录按这张表建键，防两处漂移）。
 *
 * α3 起从三件套扩为六件套，mount 序即依赖序：core-zang（脏腑）→ base（中脉六段）→
 * tool-meridian（工具脉，replaceSegment 中脉 xing）→ 两个参考工具（挂 tool: 服务，
 * 必须晚于工具脉的注册表脏腑、早于驱动）→ turn-runner（驱动，最后装）。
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
   * value 是产出 Plugin 对象的 thunk（动态 import，保证 tsx 与 dist 同源解析）。
   */
  builtins: Map<string, () => Promise<Plugin>>;
  /** 装配清单路径；缺省 <root>/.warpcode/assembly.jsonc。 */
  assemblyPath?: string;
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

/** 已装载插件的材质化描述：reload 时据此重建同 ref 的新版本。 */
interface LoadedDescriptor {
  /** 清单里的完整 ref，投影事件原样带回。 */
  ref: string;
  kind: "builtin" | "file";
  name: string;
}

/** assembly.jsonc 缺失时的零配置默认人体：内置六件套，保证开箱能跑带工具的 turn。 */
const DEFAULT_ASSEMBLY: AssemblyManifest = {
  plugins: DEFAULT_ASSEMBLY_REFS.map((ref) => ({ ref })),
};

export function createLoaderPlugin(deps: LoaderDeps): Plugin {
  const { kernel, projection } = deps;
  const assemblyPath = deps.assemblyPath ?? join(deps.root, ".warpcode", "assembly.jsonc");
  const cacheDir = deps.cacheDir ?? join(deps.root, "node_modules", ".cache", "warpcode-plugins");
  const trustFile = deps.trustFile ?? join(deps.root, ".warpcode", "plugins", "trust.json");
  const trustGate = new TrustGate(trustFile);

  // name → 已装载的 Plugin 对象。unmount 按对象身份查表（α1 内核约束），必须留存引用。
  const mountedObjects = new Map<string, Plugin>();
  // name → 材质化描述，reload 靠它找回 ref 与来源。
  const descriptors = new Map<string, LoadedDescriptor>();
  /**
   * allow-once 的本次进程信任：name → 已批准的产物 hash。
   * 绑定 hash 而非只记 name：同进程内产物变了也要重新询问；不落盘，进程退出即失效。
   */
  const sessionTrust = new Map<string, string>();
  /**
   * 同名 reload 串行链：对同一插件的并发 reload 按调用序排队，防 unmount/mount 交错。
   * 不同插件不互斥。链上存的是吞掉拒绝的 promise，避免一次失败毒化后续排队；
   * 真实拒绝经调用方拿到的 current promise 传播。
   */
  const reloadChains = new Map<string, Promise<void>>();

  /**
   * 全系统唯一的业务 mount 汇聚点（loader 自身的宿主级 mount 除外）。
   * 重复名、内核 mount 失败都从这里抛出，由上层决定是投影跳过还是 rejection。
   */
  async function mountPlugin(plugin: Plugin, descriptor: LoadedDescriptor): Promise<void> {
    if (mountedObjects.has(descriptor.name)) {
      throw new Error(`插件 "${descriptor.name}" 已装载，重复装载被拒绝（请先 unmount/reload）`);
    }
    // kernel.mount 会把 setup 异常包成 PluginMountError（cause 是原始错误），原样上抛。
    await kernel.mount(plugin);
    mountedObjects.set(descriptor.name, plugin);
    descriptors.set(descriptor.name, descriptor);
    projection.emit("pluginLoaded", { name: descriptor.name, ref: descriptor.ref });
  }

  /** 内置来源：查 thunk 表动态取 Plugin 对象，不经过构建与信任（随 npm 包同信任域）。 */
  async function materializeBuiltin(ref: string, name: string): Promise<void> {
    const thunk = deps.builtins.get(ref);
    if (!thunk) {
      throw new Error(`未知内置插件 "${ref}"；内置目录仅注册了 [${[...deps.builtins.keys()].join(", ")}]`);
    }
    const plugin = await thunk();
    await mountPlugin(plugin, { ref, kind: "builtin", name });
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

  /** file 来源完整流水线：清单 → 构建 → 信任 → 动态 import → 形状校验 → 汇聚 mount。 */
  async function materializeFile(ref: string, name: string): Promise<void> {
    assertSafePluginName(name, "assembly ref");
    const pluginDir = join(deps.root, ".warpcode", "plugins", name);
    const manifestPath = join(pluginDir, "plugin.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`file 插件 "${name}" 缺少清单：${manifestPath} 不存在`);
    }
    const manifest = parsePluginManifest(readFileSync(manifestPath, "utf8"));
    const entry = join(pluginDir, manifest.entry ?? "index.ts");

    // 先构建再谈信任：信任绑定的是"实际执行的产物"hash，附属文件改动会经 bundle 传导到 hash。
    const artifact = await buildPlugin({ name, entry, cacheDir });

    const allowed = await decideTrust(manifest.name, artifact.artifactHash);
    if (!allowed) return;

    // outfile 带 mtime → 每次构建是新 file:// URL，天然绕开 ESM 模块缓存，无需 loader hook。
    const moduleUrl = pathToFileURL(artifact.outfile).href;
    const imported = await import(moduleUrl);
    const plugin = assertPluginShape(imported, manifest.name);
    await mountPlugin(plugin, { ref, kind: "file", name });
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
      await kernel.unmount(oldPlugin);
      projection.emit("pluginUnloaded", { name, ref: descriptor.ref });
    }

    // 关键：descriptor（ref/来源/名字）是重跑材质化流水线的唯一地址，必须保留到
    // remount 成功之后。remount 失败（esbuild 构建错、形状校验失败、信任 deny）时
    // 插件保持"内核不可见但 loader 仍登记"态：listMounted 查不到，同名 reload 可重试。
    // 重跑流水线：file 插件产物 hash 变了会重新走信任询问；被 deny 则插件保持卸载态，
    // 调用方不报错、pluginTrustDenied 事件如实交代去向。
    await remount(descriptor);
  }

  const loader: PluginLoaderZang = {
    async loadAssembly() {
      const manifest = readAssembly();
      for (const entry of manifest.plugins) {
        if (entry.enabled === false) continue; // 清单存在但本次装配跳过，不产生任何事件。
        // 先尽力解析名字，让失败事件能带上 name；ref 本身非法时 name 缺省（契约允许）。
        let name: string | undefined;
        try {
          name = parseRef(entry.ref, "assembly.jsonc.plugins[].ref").name;
          await loadEntry(entry);
        } catch (error) {
          projection.emit("pluginLoadError", {
            ...(name !== undefined ? { name } : {}),
            message: formatLoadError(error),
          });
        }
      }
    },

    reload(name) {
      const previous = reloadChains.get(name) ?? Promise.resolve();
      const current = previous.then(() => doReload(name));
      // 入链的版本吞掉拒绝：链只负责串行化，不负责传播错误；
      // 返回给调用方的 current 保留原始 rejection。
      const swallowed = current.catch(() => {});
      reloadChains.set(name, swallowed);
      return current.finally(() => {
        // 只清理自己这一环：期间若有更新的 reload 入链，map 里已不是 swallowed，不能删。
        if (reloadChains.get(name) === swallowed) reloadChains.delete(name);
      });
    },

    async disposeAll() {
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
      reloadChains.clear();
      sessionTrust.clear();
    },
  };

  /** 读装配清单；文件缺失回退默认人体，语法/形状错误直接抛（见 loadAssembly 注释）。 */
  function readAssembly(): AssemblyManifest {
    if (!existsSync(assemblyPath)) return DEFAULT_ASSEMBLY;
    return parseAssemblyManifest(readFileSync(assemblyPath, "utf8"), assemblyPath);
  }

  return {
    name: "plugin-loader",
    setup(ctx) {
      // 两个宿主机制件。它们是建立单轨与交互契约的机制，不含 agent 业务。
      ctx.service("projection", () => projection);
      ctx.service("permission", () => deps.permission);
      // 编排脏腑：无 inject，运行期经闭包直接持有 kernel 与各路径。
      ctx.service("pluginLoader", () => loader);
    },
  };
}

/**
 * 把装载失败统一成可展示文本。esbuild BuildFailure 带结构化 errors 数组，
 * 优先展开成 file:line:column 文本，保证 REPL 与测试能断言诊断内容。
 */
function formatLoadError(error: unknown): string {
  if (error instanceof Error) {
    const failures = (error as { errors?: Array<{ text: string; location?: { file: string; line: number; column: number } }> }).errors;
    if (Array.isArray(failures) && failures.length > 0) {
      return failures
        .map((f) => {
          const loc = f.location ? `${f.location.file}:${f.location.line}:${f.location.column}: ` : "";
          return `${loc}${f.text}`;
        })
        .join("; ");
    }
    return error.message;
  }
  return String(error);
}
