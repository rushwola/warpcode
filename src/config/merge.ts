/**
 * 多层配置合并。
 *
 * 合并方向（后写覆盖前写，design v0.21 §8）：
 *   catalog 默认 → 全局 warpcode.jsonc → 项目 warpcode.jsonc → 环境变量标量覆盖
 *
 * 本模块只负责把三层（catalog 形态、global Config、project Config）合并成一份"原始"
 * MergedConfig；凭证解析、{env:} 插值、模型解析在 loader 里完成。
 *
 * 关键语义（§5.3/§8.2）：
 * - 标量字段（model、name、api、baseURL）：低层非 undefined 覆盖高层。
 * - env / rules 数组：整体替换（不 concat），因为顺序即优先级。
 * - request.headers / request.body：深度合并（同名 header 低层覆盖高层）。
 * - providers / models map：按 key 深度合并。
 * - permissions：项目级整体替换全局级（安全策略不做局部深合并，避免规则顺序不可预测）。
 * - features / runtime：字段级合并。
 */
import type { CatalogProvider } from "./catalog/types.js";
import type {
  AgentModelConfig,
  Config,
  FeaturesConfig,
  LspConfig,
  LspServerConfig,
  McpConfig,
  McpServerConfig,
  McpServerSource,
  ModelConfig,
  ProviderConfig,
  ReferenceConfig,
  RuntimeConfig,
  WebSearchConfig,
} from "./types.js";
import { DEFAULT_FEATURES, DEFAULT_RUNTIME } from "./types.js";

/** 合并过程中的中间结构：catalog 已注入为 providers 基础值。 */
export type MergedConfig = {
  model?: string;
  providers: Record<string, ProviderConfig>;
  agents: Record<string, AgentModelConfig>;
  features: Partial<FeaturesConfig>;
  runtime: Partial<RuntimeConfig>;
  webSearch?: WebSearchConfig;
  /** 合并后的 permissions 原始值；项目级整体替换全局级。 */
  permissions?: Config["permissions"];
  /** 合并后的 lsp servers（global + project，按 id 字段级 patch）。 */
  lsp?: LspConfig;
  /** 合并后的 references 数组（global + project，按 name 字段级 patch 后转回数组）。 */
  references?: ReferenceConfig[];
};

/** 把 catalog provider 转成同等形态的 ProviderConfig，作为合并基底。 */
function catalogToProviderConfig(catalog: CatalogProvider): ProviderConfig {
  const models: Record<string, ModelConfig> = {};
  for (const [alias, model] of Object.entries(catalog.models)) {
    models[alias] = {
      ...(model.name ? { name: model.name } : {}),
      limit: { ...model.limit },
    };
  }
  return {
    name: catalog.name,
    api: catalog.api,
    baseURL: catalog.baseURL,
    env: [...catalog.env],
    models,
  };
}

/**
 * 合并 catalog → global → project。
 *
 * @param catalogs 内置 catalog 列表
 * @param globalConfig 全局 jsonc 解析结果（已校验）
 * @param projectConfig 项目 jsonc 解析结果（已校验）
 */
export function mergeConfigs(
  catalogs: readonly CatalogProvider[],
  globalConfig: Config | undefined,
  projectConfig: Config | undefined,
): MergedConfig {
  // 1. catalog 作为 providers 基底。
  const providers: Record<string, ProviderConfig> = {};
  for (const catalog of catalogs) {
    providers[catalog.id] = catalogToProviderConfig(catalog);
  }

  // 2+3. 全局、项目依次覆盖（providers 按 id 深合并）。
  mergeIntoProviders(providers, globalConfig?.providers);
  mergeIntoProviders(providers, projectConfig?.providers);

  return {
    // 标量 model：就近覆盖。
    model: projectConfig?.model ?? globalConfig?.model,
    providers,
    agents: mergeAgents(globalConfig?.agents, projectConfig?.agents),
    features: { ...DEFAULT_FEATURES, ...globalConfig?.features, ...projectConfig?.features },
    runtime: { ...DEFAULT_RUNTIME, ...globalConfig?.runtime, ...projectConfig?.runtime },
    webSearch: projectConfig?.webSearch ?? globalConfig?.webSearch,
    // permissions：项目级整体替换全局级。
    permissions: projectConfig?.permissions ?? globalConfig?.permissions,
    lsp: mergeLspConfigs(globalConfig?.lsp, projectConfig?.lsp),
    // references：按 name 字段级 patch（project 覆盖 global），转回数组保持输出顺序确定性。
    references: mergeReferences(globalConfig?.references, projectConfig?.references),
  };
}

/**
 * 合并全局/项目两层 lsp.servers：项目级条目按 id 对全局级做字段级 patch。
 *
 * 与 MCP 的"整条替换"不同，LSP 配置是扁平的开关/命令覆盖，字段级合并更直观
 * （例如全局禁用某 server，项目级只改 extensions 不应意外重新启用它——enabled 由
 * 写入方显式声明，undefined 不覆盖）。
 */
function mergeLspConfigs(globalLsp: LspConfig | undefined, projectLsp: LspConfig | undefined): LspConfig | undefined {
  if (!globalLsp && !projectLsp) return undefined;
  const servers: Record<string, LspServerConfig> = {};
  for (const [id, cfg] of Object.entries(globalLsp?.servers ?? {})) {
    servers[id] = { ...cfg };
  }
  for (const [id, patch] of Object.entries(projectLsp?.servers ?? {})) {
    servers[id] = { ...(servers[id] ?? {}), ...patch };
  }
  return { servers };
}

/**
 * 合并全局/项目两层 references（v1.2.2）。
 *
 * 语义：按 name 转 map 做字段级 patch（project 覆盖 global），最后转回数组。
 * 与 LSP servers 同形态，但 type 字段（local|git）必须保留——所以 patch 限制为同类型，
 * 跨类型 patch（global 是 local、project 是 git）报错到 schema 阶段（schema 已通过
 * 同 name 走两次 readReference 各按自己的 type 校验，这里只负责合并字段）。
 *
 * 数组顺序：先 global 的出现顺序，再 project 中不在 global 里的新条目。
 * 这样保证设置页 "合并视图" 项目级 reference 排在全局同 name reference 之后，
 * 视觉上一致（与 LSP/MCP 行为对齐）。
 */
export function mergeReferences(
  globalRefs: ReferenceConfig[] | undefined,
  projectRefs: ReferenceConfig[] | undefined,
): ReferenceConfig[] | undefined {
  if (!globalRefs && !projectRefs) return undefined;

  const merged = new Map<string, ReferenceConfig>();
  const order: string[] = [];

  for (const ref of globalRefs ?? []) {
    if (!merged.has(ref.name)) order.push(ref.name);
    merged.set(ref.name, ref);
  }
  for (const ref of projectRefs ?? []) {
    const existing = merged.get(ref.name);
    if (existing) {
      // 同 name：按 type 分支做字段级 patch（不可改 type；只能补 description/hidden/path/url/branch）
      if (existing.type !== ref.type) {
        // schema 阶段已经按各自 type 校验，这里是兜底：跨类型 patch 一律丢弃 project 版本
        // 并保留 global（避免 type 不一致）。生产环境不太可能发生（schema 不报但合并报）。
        // 这里静默兜底更安全——已经报过的错误不应再升级。
        continue;
      }
      merged.set(ref.name, mergeReferenceFields(existing, ref));
    } else {
      order.push(ref.name);
      merged.set(ref.name, ref);
    }
  }

  return order.map((name) => merged.get(name)!);
}

/** 单条 reference 字段级 patch（同 type）。type 不可改；其余字段 undefined 不覆盖。 */
function mergeReferenceFields(
  base: ReferenceConfig,
  patch: ReferenceConfig,
): ReferenceConfig {
  if (base.type === "local" && patch.type === "local") {
    return {
      name: base.name,
      type: "local",
      path: patch.path !== undefined ? patch.path : base.path,
      ...(patch.description !== undefined ? { description: patch.description } : base.description !== undefined ? { description: base.description } : {}),
      ...(patch.hidden !== undefined ? { hidden: patch.hidden } : base.hidden !== undefined ? { hidden: base.hidden } : {}),
    };
  }
  if (base.type === "git" && patch.type === "git") {
    return {
      name: base.name,
      type: "git",
      url: patch.url !== undefined ? patch.url : base.url,
      branch: patch.branch !== undefined ? patch.branch : base.branch,
      ...(patch.description !== undefined ? { description: patch.description } : base.description !== undefined ? { description: base.description } : {}),
      ...(patch.hidden !== undefined ? { hidden: patch.hidden } : base.hidden !== undefined ? { hidden: base.hidden } : {}),
    };
  }
  // 跨 type 在外层已 continue；这里兜底返回 base。
  return base;
}

function mergeIntoProviders(
  base: Record<string, ProviderConfig>,
  override: Config["providers"],
): void {
  if (!override) return;
  for (const [id, patch] of Object.entries(override)) {
    base[id] = mergeProvider(base[id] ?? {}, patch);
  }
}

function mergeProvider(base: ProviderConfig, patch: ProviderConfig): ProviderConfig {
  const merged: ProviderConfig = { ...base };

  if (patch.name !== undefined) merged.name = patch.name;
  if (patch.api !== undefined) merged.api = patch.api;
  if (patch.baseURL !== undefined) merged.baseURL = patch.baseURL;
  // env 数组整体替换（用户写了 env 就表示"我只认这几个变量"）。
  if (patch.env !== undefined) merged.env = [...patch.env];

  // request.headers / body 深合并。
  const headers = deepMergeRecord(base.request?.headers, patch.request?.headers);
  const body = deepMergeRecord(base.request?.body, patch.request?.body);
  if (headers || body) {
    merged.request = {
      ...(headers ? { headers: headers as Record<string, string> } : {}),
      ...(body ? { body } : {}),
    };
  }

  // models map 按别名深合并。
  if (patch.models || base.models) {
    const models = { ...(base.models ?? {}) };
    for (const [alias, modelPatch] of Object.entries(patch.models ?? {})) {
      models[alias] = mergeModel(models[alias] ?? {}, modelPatch);
    }
    merged.models = models;
  }

  return merged;
}

function mergeModel(base: ModelConfig, patch: ModelConfig): ModelConfig {
  return {
    ...(patch.id !== undefined ? { id: patch.id } : base.id !== undefined ? { id: base.id } : {}),
    ...(patch.name !== undefined ? { name: patch.name } : base.name !== undefined ? { name: base.name } : {}),
    limit: { ...base.limit, ...patch.limit },
  };
}

function mergeAgents(
  globalAgents: Config["agents"],
  projectAgents: Config["agents"],
): Record<string, AgentModelConfig> {
  return { ...(globalAgents ?? {}), ...(projectAgents ?? {}) };
}

/** 两个 record 深合并；undefined 一侧被忽略；非 object 值低层覆盖高层。 */
function deepMergeRecord(
  base: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!base && !patch) return undefined;
  const result: Record<string, unknown> = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (isRecord(value) && isRecord(result[key])) {
      result[key] = deepMergeRecord(result[key] as Record<string, unknown>, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 一个带来源标记的 MCP server（合并中间态，loader 据此决定是否预信任）。 */
export type SourcedMcpServer = McpServerConfig & { source: McpServerSource };

/**
 * 合并三个来源的 MCP server 定义。
 *
 * 优先级（高 → 低）：项目 warpcode.jsonc > 全局 warpcode.jsonc > 项目 .mcp.json。
 * 与 providers 深合并不同，同名 server 采用**整条替换**语义：不同文件里的同名 server
 * 被视为对该 server 的完整重定义（stdio/http 判别联合也无法做字段级合并）。
 * runtime 阈值就近取项目级、否则全局级、否则 undefined（loader 填默认值）。
 */
export function mergeMcpServers(
  globalMcp: McpConfig | undefined,
  projectMcp: McpConfig | undefined,
  mcpJsonServers: Record<string, McpServerConfig>,
): { servers: Record<string, SourcedMcpServer>; runtime?: McpConfig["runtime"] } {
  const servers: Record<string, SourcedMcpServer> = {};

  // 从低到高依次覆盖。
  for (const [id, server] of Object.entries(mcpJsonServers)) {
    servers[id] = { ...server, source: "mcp-json" };
  }
  for (const [id, server] of Object.entries(globalMcp?.servers ?? {})) {
    servers[id] = { ...server, source: "global-jsonc" };
  }
  for (const [id, server] of Object.entries(projectMcp?.servers ?? {})) {
    servers[id] = { ...server, source: "project-jsonc" };
  }

  return {
    servers,
    runtime: projectMcp?.runtime ?? globalMcp?.runtime,
  };
}
