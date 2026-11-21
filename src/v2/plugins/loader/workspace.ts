/**
 * pluginWorkspace 脏腑（β3）：浏览器工作室的文件面后端。
 *
 * 职责是 .warpcode/plugins/ 下的受控文件 CRUD、脚手架、整插件删除与 client 构件查询。
 * 它不持有信任门、不碰内核：挂载态由 loader 闭包经 isMounted 回调告知，
 * 信任记录（trust.json）刻意不在本文件的读写面内——删除插件也不动它（见 removePlugin 注释）。
 *
 * 双层防御：HTTP 路由是外层，本脏腑每个方法入口都再过一次 plugin-paths 纯函数，
 * 未来出现新入口（REPL/测试/别的 carrier）时绕不过路径锁定。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { applyEdits, modify } from "jsonc-parser";

import { joinArtifactHash } from "./build.js";
import {
  assertSafePluginName,
  parseAssemblyManifest,
  parsePluginManifest,
  parseRef,
  type AssemblyManifest,
} from "./manifest.js";
import { DEFAULT_ASSEMBLY_REFS } from "./index.js";
import {
  PathEscapeError,
  assertWritablePath,
  resolvePluginFile,
} from "./plugin-paths.js";
import {
  SCAFFOLD_TEMPLATE_IDS,
  getScaffoldTemplate,
  type ScaffoldTemplateId,
} from "./templates.js";

/**
 * 文件面单文件上限 1 MiB：源码文件现实体量远小于此。
 * 与 HTTP 指令通道的 1MB 是两个独立常量——那边框的是整条指令信封，这里只框插件文件。
 */
export const MAX_PLUGIN_FILE_BYTES = 1024 * 1024;

/** 插件/文件不存在（路由映 404）。 */
export class PluginNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginNotFoundError";
  }
}

/** 装配状态冲突（路由映 409）：挂载态删除一类"当前状态不允许该动作"。 */
export class PluginStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginStateError";
  }
}

/** 未登记装配清单（路由映 409，β4.0）：mount 一个没进 assembly.jsonc 的插件。 */
export class PluginNotListedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginNotListedError";
  }
}

/** 脚手架同名冲突（路由映 409）。 */
export class PluginExistsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginExistsError";
  }
}

/** 文件形状错误（路由映 400）：坏清单、非法模板、删除受保护文件等。 */
export class PluginFileShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginFileShapeError";
  }
}

/** 单文件超 1 MiB（路由映 413）。 */
export class PluginPayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginPayloadTooLargeError";
  }
}

/** 文件树节点：目录路径以 / 结尾，目录的 bytes/mtimeMs 固定 0。 */
export interface PluginFileNode {
  path: string;
  type: "file" | "directory";
  bytes: number;
  mtimeMs: number;
}

/** 单文件读取回程。 */
export interface PluginFileContent {
  path: string;
  content: string;
  mtimeMs: number;
}

/** 脚手架结果：files 是实际落盘的插件相对路径。β4.0 起 scaffold 只创作、不登记清单。 */
export interface ScaffoldResult {
  name: string;
  template: ScaffoldTemplateId;
  files: string[];
}

/** 磁盘上的草稿插件：扫描 plugins 目录下各插件的 plugin.json 得到，与清单登记状态解耦。 */
export interface DraftPluginEntry {
  /** 插件目录名（= plugin.json 的 name，扫描时做一致性校验）。 */
  name: string;
  /** 是否已登记进 assembly.jsonc（true=已登记，false=纯草稿）。 */
  listed: boolean;
  /** 解析后的 plugin.json 内容。 */
  manifest: { name: string; version?: string; entry?: string; clientEntry?: string; description?: string };
}

/** client 构件查询命中：绝对路径供路由做流响应，artifactHash 是联合 hash 供缓存破坏。 */
export interface ClientArtifact {
  absolutePath: string;
  artifactHash: string;
}

/** β4 画布保存载荷：装配清单的完整三段（整体替换，不做局部 patch）。 */
export interface SavedAssembly {
  plugins: AssemblyManifest["plugins"];
  meridians: AssemblyManifest["meridians"];
  bindings: AssemblyManifest["bindings"];
}

/** β4 装配模板 id：empty 从零开始，builtin-body 回到默认七件套。 */
export type AssemblyTemplateId = "empty" | "builtin-body";


/**
 * 装配名录条目（β3 偏差 5）：工作室文件树的插件目录。
 * 数据源是 assembly.jsonc 而非内核挂载态——未挂载/被禁用的 file 插件也必须在树里可见，
 * 挂载态只决定动作条可用项，名录的真相源永远是装配清单本身。
 */
export interface AssemblyDirectoryEntry {
  /** 原始 ref（builtin:xxx / file:xxx），内置行原样展示来源前缀。 */
  ref: string;
  kind: "builtin" | "file";
  name: string;
  /** 清单缺省 enabled 即 true；false 的条目树中置灰但仍可见。 */
  enabled: boolean;
  /**
   * 隐式默认件标记（β3 dogfood 后增补）：true 表示该条目不来自磁盘清单，
   * 而是"清单文件缺失 → 加载器回退默认人体"的产物。工作室据此把它们单独分组并
   * 挂语义替换横幅；显式写进清单的 builtin 条目不带此标记。
   */
  implicit?: boolean;
}

/** pluginWorkspace 脏腑的外部操作面（runtime 门面只做转发，不重写文件逻辑）。 */
export interface PluginWorkspaceZang {
  /**
   * 读装配清单返回插件名录；清单文件缺失（全新工作区）时返回空数组，不抛错。
   * 只读面：不触碰内核与描述符表，清单语法错误按普通 Error 透出，路由映 500。
   */
  listAssembly(): AssemblyDirectoryEntry[];
  /**
   * 读"有效装配"名录：与加载器实际使用的同一份真相——清单缺失时回退默认人体
   * （条目标 implicit:true），清单存在时等价 listAssembly。工作室文件树用它
   * 把隐式默认件显形，避免"运行时挂着八件、部件页却空无一物"的认知断裂。
   */
  listEffectiveAssembly(): AssemblyDirectoryEntry[];
  /**
   * 扫描磁盘上全部插件目录并标注登记状态（β4.0 创作/编排分离）。
   * 与 listEffectiveAssembly 的合并由纯函数 partitionDraftPlugins 完成，
   * 工作室据此渲染「草稿 · 未登记」分组。
   */
  listDraftPlugins(): DraftPluginEntry[];
  /** 把已存在的磁盘插件登记进 assembly.jsonc（显式编排动作，幂等）。 */
  joinAssembly(name: string): { ok: true };
  /** 只移除清单条目、保留磁盘目录；挂载态拒绝（先 unmount）。 */
  leaveAssembly(name: string): { ok: true };
  /**
   * β4 画布保存：整体替换 plugins/meridians/bindings 三段（jsonc-parser AST 编辑，
   * 段外注释保留）。写前过 parser 权威校验，坏形状直接抛 ManifestValidationError。
   */
  saveAssembly(sections: SavedAssembly): { ok: true };
  /** β4 画布回填：读原始清单三段（无清单时回退默认人体，meridians/bindings 为空数组）。 */
  readAssemblyManifest(): AssemblyManifest;
  /** β4 应用装配模板：整体替换清单（破坏性动作，调用方负责二次确认）。 */
  applyTemplate(id: string): { ok: true };
  listFiles(name: string): PluginFileNode[];
  readFile(name: string, rel: string): PluginFileContent;
  writeFile(name: string, rel: string, content: string): { path: string; bytes: number };
  deleteFile(name: string, rel: string): { ok: true };
  scaffold(name: string, template: string): ScaffoldResult;
  removePlugin(name: string): { ok: true };
  getClientArtifact(name: string): ClientArtifact | undefined;
}

/**
 * 草稿/已登记分组纯函数（β4.0）：输入有效装配名录与磁盘草稿扫描结果，
 * 按"是否已在清单"切两组。builtin 条目不出现在草稿组（草稿只可能是 file 插件）。
 * 抽出为纯函数是为了 node 环境零 IO 单测，合并键为插件名。
 */
export function partitionDraftPlugins(
  directory: AssemblyDirectoryEntry[],
  drafts: DraftPluginEntry[],
): { declared: DraftPluginEntry[]; unlisted: DraftPluginEntry[] } {
  const listedNames = new Set(
    directory.filter((entry) => entry.kind === "file").map((entry) => entry.name),
  );
  const declared: DraftPluginEntry[] = [];
  const unlisted: DraftPluginEntry[] = [];
  for (const draft of drafts) {
    (listedNames.has(draft.name) ? declared : unlisted).push(draft);
  }
  return { declared, unlisted };
}

export interface PluginWorkspaceOptions {
  /** 工作区根：插件目录定位在 <root>/.warpcode/plugins/。 */
  root: string;
  /** esbuild 产物缓存目录，client 构件查询在这里找最新产物。 */
  cacheDir: string;
  /** 装配清单绝对路径（脚手架/删除插件时做受控 AST 编辑）。 */
  assemblyPath: string;
  /**
   * v2.1-L1：当前生效的 file 插件根（每次现取）。绑定人体时指向人体自带的 plugins/，
   * 缺省沿用工作区 <root>/.warpcode/plugins/。动态而非常量，因为用户切换人体后
   * 工作室的文件树/读写/脚手架必须立刻跟随，不允许缓存启动时的路径。
   */
  pluginsRoot?: () => string;
  /**
   * v2.1-L1：工作区绑定人体时返回其引用（如 "writer@1.0.0"），否则 undefined。
   * 绑定态下项目清单只是一行引用，一切清单写操作若不拦截会把引用覆盖坏，
   * 因此 join/leave/save/应用模板在绑定态一律 loud fail（编辑人体归阶段 7 的人体级入口）。
   */
  boundBody?: () => string | undefined;
  /** loader 闭包提供的挂载态查询；workspace 不直接持有 mountedObjects 表。 */
  isMounted(name: string): boolean;
  /**
   * loader 闭包注入的有效装配读取。"无清单回退默认人体"这条策略单点留在
   * loader/index.ts 的 readAssembly，workspace 不复制规则，只消费结果并标注
   * implicit——回退规则将来变化时没有第二个需要同步的实现。
   */
  readEffectiveAssembly(): { manifest: AssemblyManifest; implicit: boolean };
}

export function createPluginWorkspace(options: PluginWorkspaceOptions): PluginWorkspaceZang {
  /** 每次现取的插件根：绑定人体后切换，不缓存。 */
  const getPluginsRoot = options.pluginsRoot ?? (() => join(options.root, ".warpcode", "plugins"));

  /**
   * 清单写保护：绑定人体时项目清单只是一行引用，写清单会覆盖掉它。
   * 在每个会落盘 assembly.jsonc 的入口最前面调用，错误文案告诉用户该去哪里改。
   */
  function assertAssemblyWritable(): void {
    const bound = options.boundBody?.();
    if (bound !== undefined) {
      throw new PluginStateError(
        `当前工作区已绑定人体 "${bound}"，装配请在该人体上编辑；项目清单只保存人体引用，不能直接改写`,
      );
    }
  }

  /** 定位插件目录并确认存在；不存在按 404 语义报错，不回显磁盘绝对路径。 */
  function resolveExistingPluginDir(name: string): string {
    let pluginDir: string;
    try {
      pluginDir = resolvePluginFile(getPluginsRoot(), name, "");
    } catch (error) {
      // 名字白名单失败是普通 Error（400 语义），路径穿越是 PathEscapeError（403 语义）；
      // server 半按 error.name 映射状态码且看不见 loader 内部，脏腑边界必须先把名字改对。
      if (error instanceof PathEscapeError) throw error;
      throw new PluginFileShapeError(
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!existsSync(pluginDir) || !statSync(pluginDir).isDirectory()) {
      throw new PluginNotFoundError(`插件 "${name}" 不存在`);
    }
    return pluginDir;
  }

  /** 递归走插件目录；symlink 一律拒绝（前缀判定挡不住链接绕过，lstat 是唯一可靠防线）。 */
  function walk(absDir: string, relPrefix: string, nodes: PluginFileNode[]): void {
    const entries = readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new PathEscapeError(`插件路径不允许符号链接：${rel}`);
      }
      const abs = join(absDir, entry.name);
      if (entry.isDirectory()) {
        nodes.push({ path: `${rel}/`, type: "directory", bytes: 0, mtimeMs: 0 });
        walk(abs, rel, nodes);
      } else {
        const stat = statSync(abs);
        nodes.push({ path: rel, type: "file", bytes: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }

  /**
   * 给 assembly.jsonc 的 plugins 数组受控追加一条 file ref（jsonc-parser AST 编辑，
   * 保注释保格式）。已存在同名条目时幂等跳过；文件缺失则创建最小清单。
   */
  function appendAssemblyEntry(name: string): boolean {
    assertAssemblyWritable();
    const ref = `file:${name}`;
    if (!existsSync(options.assemblyPath)) {
      mkdirSync(dirname(options.assemblyPath), { recursive: true });
      writeFileSync(
        options.assemblyPath,
        `{\n  "plugins": [\n    { "ref": ${JSON.stringify(ref)} }\n  ]\n}\n`,
        "utf8",
      );
      return true;
    }

    const text = readFileSync(options.assemblyPath, "utf8");
    // 坏清单 loud fail：不向一个无法解析的真相源里追加条目。
    const manifest = parseAssemblyManifest(text, options.assemblyPath);
    const alreadyListed = manifest.plugins.some((entry) => {
      try {
        return parseRef(entry.ref, "assembly.jsonc.plugins[].ref").name === name;
      } catch {
        return false; // 邻居坏条目不阻塞本插件的幂等判定。
      }
    });
    if (alreadyListed) return false;

    const edits = modify(
      text,
      ["plugins", manifest.plugins.length],
      { ref },
      { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } },
    );
    const updated = applyEdits(text, edits);
    // 写后再验：AST 编辑的产物必须能过严格解析，绝不留半坏清单。
    parseAssemblyManifest(updated, options.assemblyPath);
    writeFileSync(options.assemblyPath, updated, "utf8");
    return true;
  }

  /** 从 assembly.jsonc 删除同名 file 条目；清单缺失或本无条目都是幂等无操作。 */
  function removeAssemblyEntry(name: string): void {
    assertAssemblyWritable();
    if (!existsSync(options.assemblyPath)) return;
    const text = readFileSync(options.assemblyPath, "utf8");
    const manifest = parseAssemblyManifest(text, options.assemblyPath);
    const index = manifest.plugins.findIndex((entry) => {
      try {
        const parsed = parseRef(entry.ref, "assembly.jsonc.plugins[].ref");
        return parsed.kind === "file" && parsed.name === name;
      } catch {
        return false;
      }
    });
    if (index < 0) return;

    // jsonc-parser 约定：value 传 undefined 即删除该数组元素。
    const edits = modify(text, ["plugins", index], undefined, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
    });
    const updated = applyEdits(text, edits);
    parseAssemblyManifest(updated, options.assemblyPath);
    writeFileSync(options.assemblyPath, updated, "utf8");
  }

  /** 在缓存目录里按文件名正则找最新产物（outfile 带 mtime，同名插件可能留多代缓存）。 */
  function newestArtifact(pattern: RegExp): string | undefined {
    if (!existsSync(options.cacheDir)) return undefined;
    const candidates = readdirSync(options.cacheDir)
      .filter((file) => pattern.test(file))
      .map((file) => {
        const absolutePath = join(options.cacheDir, file);
        return { absolutePath, mtimeMs: statSync(absolutePath).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.absolutePath;
  }

  /**
   * 清单条目 → 名录条目的共享映射。清单在 parseAssemblyManifest 已逐条过 parseRef
   * 形状校验，这里复用解析结果取 kind/name；邻居条目坏到抛错时整个请求 500——
   * 与启动期 loadAssembly 同纪律，不做"跳过坏条目"的静默降级，装配清单是启动真相源。
   */
  function toDirectoryEntries(
    manifest: AssemblyManifest,
    implicit: boolean,
  ): AssemblyDirectoryEntry[] {
    return manifest.plugins.map((entry) => {
      const parsed = parseRef(entry.ref, "assembly.jsonc.plugins[].ref");
      const directory: AssemblyDirectoryEntry = {
        ref: entry.ref,
        kind: parsed.kind,
        name: parsed.name,
        enabled: entry.enabled !== false,
      };
      // 只在真隐式时挂字段：显式清单里的 builtin 条目保持普通形状，方便客户端
      // 用 "implicit === true" 单一谓词分组。
      if (implicit) directory.implicit = true;
      return directory;
    });
  }

  return {
    listAssembly() {
      // 绑定人体时清单文件只是一行引用，parseAssemblyManifest 会把 body 字段当未知字段炸掉；
      // 改走 loader 注入的有效装配（已投影人体），名录语义不变。
      if (options.boundBody?.() !== undefined) {
        return toDirectoryEntries(options.readEffectiveAssembly().manifest, false);
      }
      // 清单缺失 = 还没有任何装配（脚手架会创建它）：空名录是合法初态。
      if (!existsSync(options.assemblyPath)) return [];
      const text = readFileSync(options.assemblyPath, "utf8");
      // 刻意不传 sourceLabel：解析器默认标签是相对名 "assembly.jsonc"，语法错误消息
      // 会经 HTTP 500 信封离进程，不能带装配清单的磁盘绝对路径（spec §4.2 错误体纪律）。
      return toDirectoryEntries(parseAssemblyManifest(text), false);
    },

    listEffectiveAssembly() {
      // 回退规则由 loader 闭包持有：本方法不感知默认人体的具体内容，只透传并标注。
      const { manifest, implicit } = options.readEffectiveAssembly();
      return toDirectoryEntries(manifest, implicit);
    },

    listDraftPlugins() {
      // 目录缺失（全新工作区）= 没有任何草稿，合法空态。
      const pluginsRoot = getPluginsRoot();
      if (!existsSync(pluginsRoot)) return [];
      const listed = new Set(
        toDirectoryEntries(options.readEffectiveAssembly().manifest, false)
          .filter((entry) => entry.kind === "file")
          .map((entry) => entry.name),
      );
      const drafts: DraftPluginEntry[] = [];
      for (const dirent of readdirSync(pluginsRoot, { withFileTypes: true })) {
        // 与 walk 同款 symlink 拒绝：lstat 判定，符号链接不进草稿枚举。
        if (!dirent.isDirectory()) continue;
        const name = dirent.name;
        const pluginDir = resolvePluginFile(pluginsRoot, name, "");
        if (statSync(pluginDir).isSymbolicLink?.() ?? false) continue;
        const manifestPath = join(pluginDir, "plugin.json");
        if (!existsSync(manifestPath)) continue; // 没有身份件的目录不是插件草稿。
        const manifest = parsePluginManifest(readFileSync(manifestPath, "utf8"));
        if (manifest.name !== name) {
          throw new PluginFileShapeError(
            `插件 "${name}" 的 plugin.json name（"${manifest.name}"）与目录名不一致`,
          );
        }
        drafts.push({ name, listed: listed.has(name), manifest });
      }
      return drafts;
    },

    joinAssembly(name) {
      // 编排动作只对已存在的磁盘插件开放：目录缺失给 404，不凭空造条目。
      resolveExistingPluginDir(name);
      appendAssemblyEntry(name);
      return { ok: true as const };
    },

    leaveAssembly(name) {
      if (options.isMounted(name)) {
        // 挂载中先 unmount：避免清单与运行态出现"已移出但还在跑"的悬空窗口。
        throw new PluginStateError(`插件 "${name}" 仍处于挂载态，请先 unmount 再移出清单`);
      }
      // 仅删清单条目，磁盘目录原样保留——插件回到草稿分组，可再次 joinAssembly。
      removeAssemblyEntry(name);
      return { ok: true as const };
    },

    saveAssembly(sections) {
      assertAssemblyWritable();
      // 写前权威校验：三段整体过 parser，坏形状直接抛（含 JSON path 的 ManifestValidationError）。
      parseAssemblyManifest(JSON.stringify(sections, null, 2), "assembly.jsonc");
      const formatting = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" as const } };
      let text = existsSync(options.assemblyPath)
        ? readFileSync(options.assemblyPath, "utf8")
        : `{\n  "plugins": [],\n  "meridians": [],\n  "bindings": []\n}\n`;
      // 三段各自 AST 替换，段外（文件头/段间）注释保留；段内被删条目的随行注释无法保全。
      for (const key of ["plugins", "meridians", "bindings"] as const) {
        const edits = modify(text, [key], sections[key], formatting);
        text = applyEdits(text, edits);
      }
      // 写后再验：绝不留半坏清单。
      parseAssemblyManifest(text, options.assemblyPath);
      mkdirSync(dirname(options.assemblyPath), { recursive: true });
      writeFileSync(options.assemblyPath, text, "utf8");
      return { ok: true as const };
    },

    readAssemblyManifest() {
      // 复用 readEffectiveAssembly 的同一份真相：无清单时拿到默认人体（三段齐整）。
      return options.readEffectiveAssembly().manifest;
    },

    applyTemplate(id) {
      assertAssemblyWritable();
      if (id !== "empty" && id !== "builtin-body") {
        throw new PluginFileShapeError(
          `未知装配模板："${id}"（可选：empty / builtin-body）`,
        );
      }
      const template: SavedAssembly =
        id === "empty"
          ? { plugins: [], meridians: [], bindings: [] }
          : {
              // 内置人体七件套，与加载器默认装配严格同源，无自定义经络/接线。
              plugins: DEFAULT_ASSEMBLY_REFS.map((ref) => ({ ref })),
              meridians: [],
              bindings: [],
            };
      // 模板是整文件替换：直接写规范 JSONC（无既有注释需要保留——语义即"重置"）。
      const text = JSON.stringify(template, null, 2) + "\n";
      parseAssemblyManifest(text, "assembly.jsonc"); // 写前校验，坏模板是编程错误。
      mkdirSync(dirname(options.assemblyPath), { recursive: true });
      writeFileSync(options.assemblyPath, text, "utf8");
      return { ok: true as const };
    },

    listFiles(name) {
      const pluginDir = resolveExistingPluginDir(name);
      const nodes: PluginFileNode[] = [];
      walk(pluginDir, "", nodes);
      return nodes;
    },

    readFile(name, rel) {
      resolveExistingPluginDir(name);
      // 内层再走一次两段锁定：路由层的校验不被信任为唯一防线。
      const absolutePath = resolvePluginFile(getPluginsRoot(), name, rel);
      if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) {
        throw new PluginNotFoundError(`插件 "${name}" 中没有文件：${rel}`);
      }
      return {
        path: rel,
        content: readFileSync(absolutePath, "utf8"),
        mtimeMs: statSync(absolutePath).mtimeMs,
      };
    },

    writeFile(name, rel, content) {
      resolveExistingPluginDir(name);
      const bytes = Buffer.byteLength(content, "utf8");
      if (bytes > MAX_PLUGIN_FILE_BYTES) {
        throw new PluginPayloadTooLargeError(
          `插件文件超过 ${MAX_PLUGIN_FILE_BYTES} 字节上限（实际 ${bytes} 字节）`,
        );
      }

      if (rel === "plugin.json") {
        // 清单专通道：严格解析 + 名字一致性，坏清单不允许落盘，避免下次装载才炸。
        // 解析器抛的是普通 Error，在脏腑边界统一包成形状错误，让路由按名字映 400 而非 500。
        let manifest;
        try {
          manifest = parsePluginManifest(content);
        } catch (error) {
          throw new PluginFileShapeError(
            `plugin.json 形状非法：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (manifest.name !== name) {
          throw new PluginFileShapeError(
            `plugin.json 的 name（"${manifest.name}"）与插件目录名（"${name}"）不一致`,
          );
        }
      } else {
        // 通用写面：扩展名白名单 + 拒点开头路径，plugin.json 拿不到这个豁免。
        assertWritablePath(rel);
      }

      const absolutePath = resolvePluginFile(getPluginsRoot(), name, rel);
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, content, "utf8");
      return { path: rel, bytes };
    },

    deleteFile(name, rel) {
      resolveExistingPluginDir(name);
      if (rel === "plugin.json") {
        // 清单是插件身份件，删了目录就成孤儿；要删整个插件走 removePlugin。
        throw new PluginFileShapeError("plugin.json 不允许单文件删除，请使用删除整插件动作");
      }
      assertWritablePath(rel);
      const absolutePath = resolvePluginFile(getPluginsRoot(), name, rel);
      if (!existsSync(absolutePath)) {
        throw new PluginNotFoundError(`插件 "${name}" 中没有文件：${rel}`);
      }
      rmSync(absolutePath, { force: true });
      return { ok: true };
    },

    scaffold(name, template) {
      // 名字白名单与模板白名单都归一为形状错误（路由映 400）；
      // 纯函数抛普通 Error，在脏腑边界改名，server 才不必理解 loader 内部错误体系。
      try {
        assertSafePluginName(name, "plugin name");
      } catch (error) {
        throw new PluginFileShapeError(
          error instanceof Error ? error.message : String(error),
        );
      }
      if (!SCAFFOLD_TEMPLATE_IDS.includes(template as ScaffoldTemplateId)) {
        throw new PluginFileShapeError(
          `未知脚手架模板："${template}"（可选：${SCAFFOLD_TEMPLATE_IDS.join(", ")}）`,
        );
      }
      const pluginsRoot = getPluginsRoot();
      const pluginDir = resolvePluginFile(pluginsRoot, name, "");
      if (existsSync(pluginDir)) {
        throw new PluginExistsError(`插件 "${name}" 已存在，脚手架拒绝覆盖`);
      }

      const files = getScaffoldTemplate(name, template as ScaffoldTemplateId);
      for (const [rel, content] of Object.entries(files)) {
        // 模板路径是服务端常量，仍过同一把锁——白名单纪律没有"内部可信"例外。
        const absolutePath = resolvePluginFile(pluginsRoot, name, rel);
        mkdirSync(dirname(absolutePath), { recursive: true });
        writeFileSync(absolutePath, content, "utf8");
      }

      // β4.0 创作/编排分离：scaffold 只落盘文件，不碰 assembly.jsonc。
      // 登记是显式的 joinAssembly 动作（工作室「加入装配」按钮），草稿先入未登记分组。
      return { name, template: template as ScaffoldTemplateId, files: Object.keys(files).sort() };
    },

    removePlugin(name) {
      if (options.isMounted(name)) {
        // 强制显式 unmount：不许删正在跑 turn 的代码，描述符与内核状态也不会留下悬空引用。
        throw new PluginStateError(`插件 "${name}" 仍处于挂载态，请先 unmount 再删除`);
      }
      const pluginDir = resolveExistingPluginDir(name);
      rmSync(pluginDir, { recursive: true, force: true });
      removeAssemblyEntry(name);
      // 刻意不删 trust.json 的同名记录：它绑定的是产物 hash，目录没了记录自然不再命中，
      // 将来同名新插件 hash 不同仍会重新询问。删记录没有安全收益，还多开一条信任文件写路径。
      return { ok: true };
    },

    getClientArtifact(name) {
      resolveExistingPluginDir(name);
      // 名字只含白名单字符，点号转义后拼文件名正则：host 是 <name>-<mtime>.mjs，
      // client 多一段 -client- 中缀，两个锚点互不误匹配。
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const clientOutfile = newestArtifact(new RegExp(`^${escaped}-client-\\d+\\.mjs$`));
      if (!clientOutfile) return undefined; // 没构建过 client 半（含 host-only 插件）。
      const hostOutfile = newestArtifact(new RegExp(`^${escaped}-\\d+\\.mjs$`));
      // 正常路径下 host 产物必先于 client 存在；防御性兜底：缺 host 时联合 hash 退化为单产物 hash。
      const artifactHash = hostOutfile
        ? joinArtifactHash(hostOutfile, clientOutfile)
        : joinArtifactHash(clientOutfile);
      return { absolutePath: clientOutfile, artifactHash };
    },
  };
}
