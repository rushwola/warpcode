/**
 * PluginFilesClient：β3 插件文件面七路由的浏览器传输（spec §4.2 的客户端对偶）。
 *
 * 与 HttpWsCarrier 同纪律：
 * 1. 零 DOM、零 React，只用全局 fetch——浏览器与 Node 22+（undici）都提供该全局，
 *    vitest 因此能在 node 环境注假 fetch 直接跑同一份代码；
 * 2. 只做机制：URL 拼装、信封解包、错误 name 重建，不持有任何文件/编辑器状态——
 *    草稿状态在 studio-draft-store，视图状态在 reducer，本类可随时 new 新实例；
 * 3. 对 v2 内核零引用：文件面类型住在 loader 脏腑（client 边界规则五 b 不可达），
 *    本文件按导线形状手抄结构副本，与 src/lib/contract.ts 的副本纪律一致；服务端
 *    改字段形状时，这里的窄化守卫会在测试里红盘，而不是让坏数据静默进 UI。
 *
 * 错误语义与指令通道 carrier 对齐：服务端统一信封 {error:{name,message}}，
 * 客户端按信封重建 Error 并保留 .name（PluginNotFoundError/PluginStateError 等
 * 调用方仍按名字判分支），拿不到 JSON 信封时退化为 HTTP 状态码文案。
 */

/** 文件树节点（结构副本，真身见 loader/workspace.ts 的 PluginFileNode）。 */
export interface PluginFileNode {
  /** 插件内相对路径；目录以 / 结尾。 */
  path: string;
  type: "file" | "directory";
  bytes: number;
  mtimeMs: number;
}

/** 单文件读取回程（结构副本）。 */
export interface PluginFileContent {
  path: string;
  content: string;
  mtimeMs: number;
}

/** 脚手架模板 id 的客户端副本（真身是 loader/templates.ts 的 ScaffoldTemplateId）。 */
export type ScaffoldTemplateId = "needle" | "needle-client";

/** 脚手架结果（结构副本）。β4.0 起只含创作产物，不再有清单登记字段。 */
export interface ScaffoldResult {
  name: string;
  template: ScaffoldTemplateId;
  files: string[];
}

/** 磁盘草稿插件条目（结构副本，真身是 loader/workspace.ts 的 DraftPluginEntry）。 */
export interface DraftPluginView {
  name: string;
  listed: boolean;
  manifest: {
    name: string;
    version?: string;
    entry?: string;
    clientEntry?: string;
    description?: string;
  };
}

/** 写文件回程。 */
export interface WriteFileResult {
  path: string;
  bytes: number;
}

/** 删除类动作的回程形状。 */
export type OkResult = { ok: true };

/** 列目录树路由的响应信封。 */
export interface ListFilesResponse {
  plugin: string;
  files: PluginFileNode[];
}

/**
 * 装配名录条目（结构副本，真身是 loader/workspace.ts 的 AssemblyDirectoryEntry）。
 * 工作室文件树据此枚举插件：builtin 置灰不可编辑，file 条目才允许展开文件级操作。
 */
export interface AssemblyEntryView {
  ref: string;
  kind: "builtin" | "file";
  name: string;
  enabled: boolean;
  /**
   * 隐式默认件（仅 effective=1 视图可能出现）：true 表示条目来自"无清单回退
   * 默认人体"，工作室把它们单独置灰分组；字段缺省即显式清单条目。
   */
  implicit?: boolean;
}

export interface PluginFilesClientOptions {
  /**
   * fetch 接缝：生产用全局 fetch；测试注入桩。
   * 与 carrier 同源的浏览器品牌检查教训见构造函数注释。
   */
  fetchImpl?: typeof fetch;
}

/** 安全收窄助手：只认普通对象，数组/null 不算。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/**
 * 按错误响应体重建 Error：保留服务端归一化后的 name/message，
 * 让 `error.name === "PluginNotFoundError"` 一类分支跨 HTTP 边界同形。
 * 拿不到 JSON 信封时退化为状态码文案，绝不把响应体原样拼进消息。
 */
async function toTransportError(response: Response): Promise<Error> {
  let name = "Error";
  let message = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as { error?: { name?: string; message?: string } };
    if (body.error && typeof body.error.message === "string") {
      name = typeof body.error.name === "string" ? body.error.name : "Error";
      message = body.error.message;
    }
  } catch {
    // 非 JSON 错误页（理论上不该出现，路由层统一信封）：保留状态码文案即可。
  }
  const error = new Error(message);
  error.name = name;
  return error;
}

/**
 * 把插件内相对路径按段百分号编码：目录分隔符 / 保留，段内特殊字符（空格、中文、
 * % 等）各自编码。服务端路由会再 decode 一次并过路径锁定，客户端编码不是安全边界，
 * 只负责把任意合法 rel 拼成合法 URL——安全仍由 plugin-paths 纯函数兜底。
 */
function encodeRelPath(rel: string): string {
  return rel
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** 窄化单个文件树节点；字段缺失/类型不符即抛形状错误，不让坏帧进文件树组件。 */
function narrowFileNode(value: unknown): PluginFileNode {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.path !== "string" ||
    (record.type !== "file" && record.type !== "directory") ||
    typeof record.bytes !== "number" ||
    typeof record.mtimeMs !== "number"
  ) {
    throw new Error("响应形状非法：plugin-files 列表项缺少合法字段");
  }
  return {
    path: record.path,
    type: record.type,
    bytes: record.bytes,
    mtimeMs: record.mtimeMs,
  };
}

export class PluginFilesClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, options: PluginFilesClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    // 必须用箭头函数包住全局 fetch，不能直接存裸引用：浏览器原生 fetch 是 Web IDL
    // 平台方法，强制接收器为 Window——之后以 this.fetchImpl(...) 方法形式调用时
    // this 是客户端实例，Chrome 抛 "Failed to execute 'fetch' on 'Window':
    // Illegal invocation"。包体内还必须显式写 globalThis.fetch(...)：ESM 严格模式下
    // 裸标识符调用的 this 是 undefined，照样过不了品牌检查，只有成员调用把接收器
    // 钉成 globalThis（浏览器里即 window）才合法。Node（undici）不做该品牌检查，
    // Node 测试全绿也漏得掉，carrier 的同型单测已为这个事故站岗，本类用同款包裹。
    this.fetchImpl =
      options.fetchImpl ??
      ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  }

  /**
   * 取装配名录：GET /api/plugins（与脚手架 POST 同资源的集合读）。
   * 逐条窄化，坏条目整条抛错而不是渲染半棵树——名录是文件树的根，坏数据宁可空态报错。
   */
  async listAssembly(): Promise<AssemblyEntryView[]> {
    return this.fetchDirectory("");
  }

  /**
   * 取有效装配名录：GET /api/plugins?effective=1。无清单工作区也会回七件默认人体
   * （implicit:true），工作室文件树用它把"运行时实际装着什么"显形；裸 listAssembly
   * 的磁盘清单语义保留给装配树的未挂载行计算，两个真相源不混用。
   */
  async listEffectiveAssembly(): Promise<AssemblyEntryView[]> {
    return this.fetchDirectory("?effective=1");
  }

  /**
   * 草稿枚举（β4.0）：GET /api/plugins/drafts，返回磁盘上全部插件及登记状态。
   * 与 listEffectiveAssembly（清单真相）合并由 UI 侧纯函数完成，传输层只负责取数。
   */
  async listDraftPlugins(): Promise<DraftPluginView[]> {
    const data = await this.requestJson(`${this.baseUrl}/api/plugins/drafts`, {
      method: "GET",
    });
    const record = asRecord(data);
    if (!record || !Array.isArray(record.drafts)) {
      throw new Error("响应形状非法：plugins 草稿枚举缺少 drafts 数组");
    }
    return record.drafts.map((raw): DraftPluginView => {
      const entry = asRecord(raw);
      const manifest = asRecord(entry?.manifest);
      if (
        !entry ||
        typeof entry.name !== "string" ||
        typeof entry.listed !== "boolean" ||
        !manifest ||
        typeof manifest.name !== "string"
      ) {
        throw new Error("响应形状非法：草稿条目缺少合法字段");
      }
      return {
        name: entry.name,
        listed: entry.listed,
        manifest: manifest as DraftPluginView["manifest"],
      };
    });
  }

  /** β4 画布回填：读原始清单三段（GET /api/plugins/manifest）。 */
  async readAssemblyManifest(): Promise<{
    plugins: AssemblyEntryView[];
    meridians: unknown[];
    bindings: unknown[];
  }> {
    const data = await this.requestJson(`${this.baseUrl}/api/plugins/manifest`, {
      method: "GET",
    });
    const record = asRecord(data);
    const manifest = asRecord(record?.manifest);
    if (!manifest || !Array.isArray(manifest.plugins)) {
      throw new Error("响应形状非法：manifest 缺少 plugins 数组");
    }
    return {
      plugins: manifest.plugins as AssemblyEntryView[],
      meridians: Array.isArray(manifest.meridians) ? manifest.meridians : [],
      bindings: Array.isArray(manifest.bindings) ? manifest.bindings : [],
    };
  }

  /** 名录拉取与逐条窄化的共享实现，两个公开方法只差查询参数。 */
  private async fetchDirectory(query: string): Promise<AssemblyEntryView[]> {
    const data = await this.requestJson(`${this.baseUrl}/api/plugins${query}`, {
      method: "GET",
    });
    const record = asRecord(data);
    if (!record || !Array.isArray(record.plugins)) {
      throw new Error("响应形状非法：plugins 名录缺少 plugins 数组");
    }
    return record.plugins.map((raw): AssemblyEntryView => {
      const entry = asRecord(raw);
      if (
        !entry ||
        typeof entry.ref !== "string" ||
        (entry.kind !== "builtin" && entry.kind !== "file") ||
        typeof entry.name !== "string" ||
        typeof entry.enabled !== "boolean"
      ) {
        throw new Error("响应形状非法：plugins 名录条目缺少合法字段");
      }
      const view: AssemblyEntryView = {
        ref: entry.ref,
        kind: entry.kind,
        name: entry.name,
        enabled: entry.enabled,
      };
      // implicit 是可选布尔：缺省/false 都归一为不带字段，与服务端形状保持一致。
      if (entry.implicit === true) view.implicit = true;
      return view;
    });
  }

  /** 列插件目录树：GET /api/plugin-files?plugin=<name>。 */
  async listFiles(name: string): Promise<PluginFileNode[]> {
    const url = `${this.baseUrl}/api/plugin-files?plugin=${encodeURIComponent(name)}`;
    const data = await this.requestJson(url, { method: "GET" });
    const record = asRecord(data);
    if (!record || !Array.isArray(record.files)) {
      throw new Error("响应形状非法：plugin-files 列表缺少 files 数组");
    }
    return record.files.map(narrowFileNode);
  }

  /** 读单文件：GET /api/plugin-files/<name>/<rel...>。 */
  async readFile(name: string, rel: string): Promise<PluginFileContent> {
    const data = await this.requestJson(this.fileUrl(name, rel), { method: "GET" });
    const record = asRecord(data);
    if (
      !record ||
      typeof record.path !== "string" ||
      typeof record.content !== "string" ||
      typeof record.mtimeMs !== "number"
    ) {
      throw new Error("响应形状非法：plugin-files 文件回程缺少合法字段");
    }
    return { path: record.path, content: record.content, mtimeMs: record.mtimeMs };
  }

  /** 写单文件：PUT 同 URL，body 固定 {content} 信封；1MiB 上限由服务端强制（413）。 */
  async writeFile(name: string, rel: string, content: string): Promise<WriteFileResult> {
    const data = await this.requestJson(this.fileUrl(name, rel), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
    const record = asRecord(data);
    if (!record || typeof record.path !== "string" || typeof record.bytes !== "number") {
      throw new Error("响应形状非法：plugin-files 写回程缺少合法字段");
    }
    return { path: record.path, bytes: record.bytes };
  }

  /** 删单文件：DELETE 同 URL（plugin.json 受服务端保护，拒绝在此回 400）。 */
  async deleteFile(name: string, rel: string): Promise<OkResult> {
    const data = await this.requestJson(this.fileUrl(name, rel), { method: "DELETE" });
    return this.narrowOk(data, "plugin-files 删除");
  }

  /** 脚手架：POST /api/plugins，服务端 201 创建语义；body {name, template}。 */
  async scaffold(name: string, template: ScaffoldTemplateId): Promise<ScaffoldResult> {
    const data = await this.requestJson(`${this.baseUrl}/api/plugins`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, template }),
    });
    const record = asRecord(data);
    if (
      !record ||
      typeof record.name !== "string" ||
      typeof record.template !== "string" ||
      !Array.isArray(record.files)
    ) {
      throw new Error("响应形状非法：plugins 脚手架回程缺少合法字段");
    }
    return {
      name: record.name,
      template: record.template as ScaffoldTemplateId,
      files: record.files as string[],
    };
  }

  /** 删整个插件：DELETE /api/plugins/<name>；挂载态由服务端拒成 409，先 unmount。 */
  async removePlugin(name: string): Promise<OkResult> {
    const url = `${this.baseUrl}/api/plugins/${encodeURIComponent(name)}`;
    const data = await this.requestJson(url, { method: "DELETE" });
    return this.narrowOk(data, "plugins 整插件删除");
  }

  /**
   * 构造 client 构件 URL（不发起 fetch）：沙箱 iframe 的 src 直接指向它，
   * 浏览器导航请求不经本类的 fetch 缝。artifactHash 存在时挂 ?hash= 做缓存破坏——
   * 构件文件名带 mtime 但路由 URL 恒定，改码重建后必须逼浏览器换新一代 iframe。
   */
  clientArtifactUrl(name: string, artifactHash?: string): string {
    const base = `${this.baseUrl}/api/plugin-artifacts/${encodeURIComponent(name)}/client`;
    return artifactHash ? `${base}?hash=${encodeURIComponent(artifactHash)}` : base;
  }

  // ── 内部助手 ──

  /** 拼单文件路由 URL：插件名单段编码，rel 按段编码保留目录分隔符。 */
  private fileUrl(name: string, rel: string): string {
    return `${this.baseUrl}/api/plugin-files/${encodeURIComponent(name)}/${encodeRelPath(rel)}`;
  }

  /** 统一请求：非 2xx 按错误信封重建并抛错，2xx 解 JSON 交给调用方窄化。 */
  private async requestJson(url: string, init: RequestInit): Promise<unknown> {
    const response = await this.fetchImpl(url, init);
    if (response.status < 200 || response.status >= 300) {
      throw await toTransportError(response);
    }
    return response.json();
  }

  /** 窄化 {ok:true} 回程；删除类两路由共用。 */
  private narrowOk(data: unknown, label: string): OkResult {
    const record = asRecord(data);
    if (!record || record.ok !== true) {
      throw new Error(`响应形状非法：${label}回程缺少 ok:true`);
    }
    return { ok: true };
  }
}
