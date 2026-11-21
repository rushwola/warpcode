/**
 * loader 测试支架：在临时工作区上装配真实 loader 插件（esbuild + 动态 import 全走真路径），
 * 权限网关换成脚本化替身，projection 用真实内核总线供事件断言。
 *
 * 与 kernel-harness 的分工：那里挂 projection 宿主测段体；这里测的是 loader 本身，
 * projection/permission 两个机制件由被测 loader 自己注册（生产同构）。
 */
import { Kernel, TypedEventBus } from "../../../src/v2/kernel/index.js";
import type { Plugin } from "../../../src/v2/kernel/index.js";
import type {
  ProjectionBus,
  ProjectionEvents,
} from "../../../src/v2/contract/events.js";
import type { PermissionResponse } from "../../../src/v2/contract/commands.js";
import {
  createLoaderPlugin,
  type PluginLoaderZang,
} from "../../../src/v2/plugins/loader/index.js";
import type { PluginWorkspaceZang } from "../../../src/v2/plugins/loader/workspace.js";
import type { BodyStore } from "../../../src/v2/plugins/loader/body-store.js";
import type {
  PermissionPrompt,
  PermissionRequester,
} from "../../../src/v2/plugins/loader/trust.js";

/** 脚本化权限网关：按预置队列应答，记录全部询问参数；未编排的询问直接抛错（loud fail）。 */
export class ScriptedPermission implements PermissionRequester {
  /** 全量询问留痕（判别联合：plugin_trust / tool_confirm 两类都可能出现）。 */
  readonly calls: PermissionPrompt[] = [];
  private readonly responses: PermissionResponse[];

  constructor(responses: PermissionResponse[] = []) {
    this.responses = [...responses];
  }

  async request(prompt: PermissionPrompt): Promise<PermissionResponse> {
    this.calls.push(prompt);
    const response = this.responses.shift();
    if (response === undefined) {
      // 错误线索按询问类别分支，避免在联合类型上硬取不存在的字段。
      const label = prompt.kind === "plugin_trust"
        ? `plugin=${prompt.plugin}`
        : `tool=${prompt.tool}`;
      throw new Error(`ScriptedPermission：未编排的权限询问（${label}）`);
    }
    return response;
  }
}

export interface LoaderHarness {
  kernel: Kernel;
  projection: ProjectionBus;
  permission: ScriptedPermission;
  loader: PluginLoaderZang;
  /** β3 文件面脏腑（与 loader 同插件注册的第四个 service key）。 */
  workspace: PluginWorkspaceZang;
  /** loader 自己的 Plugin 对象，cleanup 时按身份 unmount。 */
  loaderPlugin: Plugin;
  cleanup(): Promise<void>;
}

export interface MakeLoaderOptions {
  /** 临时工作区根（插件目录/清单/信任记录/缓存都落这里）。 */
  root: string;
  /** 内置目录；缺省空表（需要 builtin 路径的测试自行注入 stub thunk）。 */
  builtins?: Map<string, () => Promise<Plugin>>;
  /** 测试专用静默信任；生产装配永不传 true。 */
  autoTrust?: boolean;
  assemblyPath?: string;
  trustFile?: string;
  cacheDir?: string;
  /** v2.1-L1：注入临时人体库；缺省走 loader 默认（~/.warpcode/bodies，仅遇引用形态才会触碰）。 */
  bodyStore?: BodyStore;
}

export async function makeLoaderHarness(options: MakeLoaderOptions): Promise<LoaderHarness> {
  const kernel = new Kernel();
  const projection = new TypedEventBus<ProjectionEvents>();
  const permission = new ScriptedPermission();
  const loaderPlugin = createLoaderPlugin({
    kernel,
    projection,
    permission,
    root: options.root,
    builtins: options.builtins ?? new Map(),
    ...(options.autoTrust ? { autoTrust: true } : {}),
    ...(options.assemblyPath !== undefined ? { assemblyPath: options.assemblyPath } : {}),
    ...(options.trustFile !== undefined ? { trustFile: options.trustFile } : {}),
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    ...(options.bodyStore !== undefined ? { bodyStore: options.bodyStore } : {}),
  });

  // 宿主级 mount：loader 是唯一的宿主例外，测试与 createV2Runtime 走同一条装配路径。
  await kernel.mount(loaderPlugin);
  // 两个脏腑 key 同插件注册，一次 preheat 把两个 service 都实例化。
  await kernel.preheat("pluginLoader", "pluginWorkspace");
  const snap = kernel.snapshot();
  let loader: PluginLoaderZang;
  let workspace: PluginWorkspaceZang;
  try {
    loader = snap.zang.pluginLoader as PluginLoaderZang;
    workspace = snap.zang.pluginWorkspace as PluginWorkspaceZang;
  } finally {
    snap.release();
  }

  return {
    kernel,
    projection,
    permission,
    loader,
    workspace,
    loaderPlugin,
    async cleanup() {
      await kernel.unmount(loaderPlugin).catch(() => {});
    },
  };
}

/** 最常见的合法 file 插件 fixture：一根 before:mou observe 针，type-only 引用内核类型。 */
export const OK_PLUGIN_FILES: Record<string, string> = {
  "plugin.json": JSON.stringify({ name: "ok-plugin", version: "0.0.1", entry: "index.ts" }, null, 2),
  "index.ts": `import type { Plugin } from "warpcode/kernel-types";
const plugin: Plugin = {
  name: "ok-plugin",
  setup(ctx) {
    ctx.on("central", "before:mou", { kind: "observe" }, async (_qi, next) => {
      await next();
    });
  },
};
export default plugin;
`,
};

/** 语法非法的 TS fixture，esbuild 构建必失败。 */
export const BROKEN_PLUGIN_FILES: Record<string, string> = {
  "plugin.json": JSON.stringify({ name: "broken-plugin", entry: "index.ts" }),
  "index.ts": "const broken = (;\n",
};

/**
 * β3 双半插件 fixture：host 半是最小合法 Plugin，client 半带一个本地相对导入，
 * 用来验证 browser 平台默认全打包（greet 必须被打进同一个 .mjs）。
 * client 半刻意不碰 DOM，保证 node 环境下也能被 esbuild 正常构建与断言。
 */
export const OK_CLIENT_PLUGIN_FILES: Record<string, string> = {
  "plugin.json": JSON.stringify(
    {
      name: "ok-client-plugin",
      version: "0.0.1",
      entry: "index.ts",
      clientEntry: "client/index.tsx",
    },
    null,
    2,
  ),
  "index.ts": `import type { Plugin } from "warpcode/kernel-types";
const plugin: Plugin = {
  name: "ok-client-plugin",
  setup() {},
};
export default plugin;
`,
  // .js 后缀指向 .ts 源文件是 TS 的标准解析约定，esbuild 打包时正常解析。
  "client/index.tsx": `import { greet } from "./greet.js";
export function mountClient(): string {
  return greet("ok-client-plugin");
}
`,
  "client/greet.ts": `export function greet(name: string): string {
  return \`hello \${name}\`;
}
`,
};

/**
 * reload 专用 fixture：注册一个带版本号的脏腑 + 一根针，
 * 测试经 kernel 机制事件（needle removed/added、service:disposed）观察热替换。
 */
export function reloadPluginFiles(version: string): Record<string, string> {
  return {
    "plugin.json": JSON.stringify({ name: "reload-plugin", entry: "index.ts" }),
    "index.ts": `import type { Plugin } from "warpcode/kernel-types";
const plugin: Plugin = {
  name: "reload-plugin",
  setup(ctx) {
    ctx.service("reloadMarker", () => ({ version: ${JSON.stringify(version)} }));
    ctx.on("central", "before:mou", { kind: "observe" }, async (_qi, next) => {
      await next();
    });
  },
};
export default plugin;
`,
  };
}

/** 收集投影事件留痕（只订 loader 相关四个，turn 族事件在 loader 测试里不会出现）。 */
export function collectLoaderEvents(bus: ProjectionBus): Array<{ event: string; payload: unknown }> {
  const events: Array<{ event: string; payload: unknown }> = [];
  const names = ["pluginLoaded", "pluginUnloaded", "pluginLoadError", "pluginTrustDenied"] as const;
  for (const name of names) {
    bus.subscribe(name, (payload: unknown) => events.push({ event: name, payload }));
  }
  return events;
}

/**
 * central 经络定义者 stub：file 插件 fixture 都往 central 扎针，生产装配里 base
 * 插件先 mount 负责 defineMeridian，单测用这个最小替身占位，必须排在 file 插件之前。
 */
export function centralStubPlugin(): Plugin {
  return {
    name: "base-stub",
    setup(ctx) {
      ctx.defineMeridian("central", ["ru", "cai", "mou", "xing", "fu", "he"]);
    },
  };
}

/** 判定 promise 是否在有限个微任务内落定（测"reload 被在飞句柄挂起"用）。 */
export async function isSettled(promise: Promise<unknown>, ticks = 5): Promise<boolean> {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
  return done;
}
