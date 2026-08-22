/**
 * 配置主加载器。
 *
 * 职责：发现两级 warpcode.jsonc → 解析 JSONC → schema 校验 → catalog/全局/项目多层合并
 * → 环境变量标量覆盖 → 解析凭证与 {env:} 插值 → 产出冻结的 ResolvedConfig。
 *
 * 内核模块只消费 ResolvedConfig，不再自己读 process.env（design v0.21 §10）。
 * 不做热重载：改配置后重启生效。
 */
import { existsSync, readFileSync } from "node:fs";

// 副作用 import：在读取 process.env 覆盖项之前，先把两级 .env 解析进 process.env。
// 必须放在其它 config 内部 import 之前，保证 dotenv 合并先于本模块 applyEnvOverrides。
import "./env.js";

import { WarpcodeError } from "../utils/errors.js";
import { resolvePermissionPolicy } from "../permissions/config.js";
import { buildProviderRegistry } from "../llm/factory.js";
import { listCatalogProviders, getCatalogProvider } from "./catalog/index.js";
import { parseJsonc, assertValidConfig } from "./schema.js";
import { mergeConfigs, mergeMcpServers, type MergedConfig, type SourcedMcpServer } from "./merge.js";
import { interpolateEnvVars } from "./interpolation.js";
import { interpolateMcpStrings } from "./mcp-interpolation.js";
import { loadMcpJson } from "./mcp-json.js";
import { resolveCredential } from "./auth/resolve.js";
import { globalConfigPath, projectConfigPath } from "./paths.js";
import { parseModelRef } from "./model-ref.js";
import {
  BUILTIN_LSP_SERVER_IDS,
  DEFAULT_FEATURES,
  DEFAULT_MCP_RUNTIME,
  DEFAULT_RUNTIME,
  FALLBACK_CONTEXT_WINDOW,
  type Config,
  type ConfigScope,
  type LspServerConfig,
  type McpServerConfig,
  type ReferenceConfig,
  type ResolvedConfig,
  type ResolvedLspConfig,
  type ResolvedLspServerConfig,
  type ResolvedMcpConfig,
  type ResolvedMcpServerConfig,
  type ResolvedProviderConfig,
  type ResolvedReference,
} from "./types.js";

export type LoadConfigOptions = {
  /** 工作区根目录；缺省 process.cwd()。 */
  cwd?: string;
  /** auth.json 路径（测试注入）。 */
  authPath?: string;
  /**
   * 静默模式：不向 stderr 打印"provider 缺凭证已跳过"这类 info 日志。
   * 默认 false（启动时需要让用户看到为何某个 provider 不可用）。facade 的
   * listProviders/config show 自己会展示凭证状态，传 true 避免重复打印。
   */
  quiet?: boolean;
};

export function loadConfig(options: LoadConfigOptions = {}): ResolvedConfig {
  const cwd = options.cwd ?? process.cwd();

  const globalConfig = readConfigFile(globalConfigPath(), "global");
  const projectConfig = readConfigFile(projectConfigPath(cwd), "project");

  const merged = mergeConfigs(listCatalogProviders(), globalConfig, projectConfig);
  applyEnvOverrides(merged);

  // 读取只读的标准 .mcp.json（生态共享文件，Warpcode 不写）。非法格式只 warn 不抛，
  // 信任审批是第二道防线——未信任的项目级 server 不会被连接。
  const mcpJson = loadMcpJson(cwd);
  for (const w of mcpJson.warnings) console.warn(`[config] ${w}`);

  const providers = resolveProviders(merged, options.authPath, options.quiet ?? false);
  const mcp = resolveMcp(globalConfig, projectConfig, mcpJson.servers, cwd);
  const lsp = resolveLsp(globalConfig?.lsp, projectConfig?.lsp);

  const config: ResolvedConfig = {
    model: merged.model ?? "",
    providers,
    registry: buildProviderRegistry(providers),
    agents: merged.agents,
    permissions: resolvePermissionPolicy(merged.permissions),
    features: { ...DEFAULT_FEATURES, ...merged.features },
    runtime: { ...DEFAULT_RUNTIME, ...merged.runtime },
    ...(merged.webSearch ? { webSearch: merged.webSearch } : {}),
    mcp,
    lsp,
    // v1.2.2：references 数组形态归一（git branch 已默认 "main"）；path 在 ReferenceService
    // 启动时 resolve 为绝对路径（loader 不做文件系统探测，避免启动卡顿）。
    references: resolveReferences(merged.references),
  };

  validateModelRefs(config);

  return Object.freeze(config);
}

/** 读取并校验一个 warpcode.jsonc 文件；不存在返回 undefined。 */
function readConfigFile(path: string, label: string): Config | undefined {
  if (!existsSync(path)) return undefined;

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new WarpcodeError(`Failed to read ${label} config at ${path}: ${(error as Error).message}`);
  }

  const parsed = parseJsonc(text, path);
  return assertValidConfig(parsed);
}

/**
 * 合并三源 MCP server、完成 env/header 的 {env:}/${env:} 插值、归约默认值，
 * 产出内核消费的 ResolvedMcpConfig。
 *
 * - stdio：args 默认 []、env 默认 {}、cwd 缺省 workspace root、enabled 默认 true；
 * - http：headers 默认 {}、enabled 默认 true；
 * - 插值缺失变量替空串并 warn（不抛错，让启动继续，交由连接期/信任期暴露）。
 */
function resolveMcp(
  globalConfig: Config | undefined,
  projectConfig: Config | undefined,
  mcpJsonServers: Record<string, McpServerConfig>,
  workspaceRoot: string,
): ResolvedMcpConfig {
  const { servers: sourced, runtime } = mergeMcpServers(
    globalConfig?.mcp,
    projectConfig?.mcp,
    mcpJsonServers,
  );

  const resolved: Record<string, ResolvedMcpServerConfig> = {};
  for (const [id, server] of Object.entries(sourced)) {
    resolved[id] = resolveMcpServer(id, server, workspaceRoot);
  }

  return {
    servers: resolved,
    runtime: { ...DEFAULT_MCP_RUNTIME, ...runtime },
  };
}

function resolveMcpServer(
  id: string,
  server: SourcedMcpServer,
  workspaceRoot: string,
): ResolvedMcpServerConfig {
  const base = { id, source: server.source };

  if (server.transport === "stdio") {
    // env 插值统一支持 ${env:VAR}（推荐）与旧语法 {env:VAR}（向后兼容）。
    const envResult = interpolateMcpStrings(server.env ?? {}, `mcp.servers.${id}.env`);
    for (const w of envResult.warnings) console.warn(`[config] ${w.message}`);

    return {
      ...base,
      transport: "stdio",
      command: server.command,
      args: server.args ? [...server.args] : [],
      env: envResult.value,
      ...(server.cwd ? { cwd: server.cwd } : { cwd: workspaceRoot }),
      enabled: server.enabled ?? true,
    };
  }

  // http
  const headerResult = interpolateMcpStrings(server.headers ?? {}, `mcp.servers.${id}.headers`);
  for (const w of headerResult.warnings) console.warn(`[config] ${w.message}`);

  return {
    ...base,
    transport: "http",
    url: server.url,
    headers: headerResult.value,
    enabled: server.enabled ?? true,
    ...(server.oauth ? { oauth: server.oauth } : {}),
  };
}

/**
 * 把合并后的 LSP 配置归约成运行时 ResolvedLspConfig。
 *
 * 与 MCP 不同，LSP 的 24 个内置 server 由 catalog（src/lsp/catalog/builtin.ts）在构造
 * LspManager 时按 workspaceRoot 生成默认值；这里只负责把用户 jsonc 里的 lsp.servers
 * patch 转成一份"覆盖表"：
 *   - 内置 id：enabled 默认 true；用户可显式 enabled:false 关掉（从结果过滤掉）；
 *   - 自定义 id（不在 BUILTIN_LSP_SERVER_IDS）：schema 已强制 command+extensions 非空，
 *     这里原样保留，作为自定义 server 交给 LspManager；
 *   - env/command/args/initialization 里的字符串做 ${env:VAR} 插值（缺失替空串并 warn）。
 *
 * 注意：catalog 的默认 command/extensions 不在这里复制（会产生双源真相），runtime 层
 * 把这里的 resolved 覆盖应用到 buildBuiltinServers() 的结果上即可。
 */
function resolveLsp(
  globalLsp: Config["lsp"],
  projectLsp: Config["lsp"],
): ResolvedLspConfig {
  const servers: ResolvedLspServerConfig[] = [];
  const disabledBuiltins = new Map<string, ConfigScope>();

  // 复刻 mergeLspConfigs 的字段级 patch（项目覆盖全局），同时记录每个 id 的来源层：
  // 仅全局有=user；项目有（无论全局是否有）=project。catalog 内置且未被任何 jsonc
  // 提及的 server 不进 resolved 覆盖表（由 catalog 默认补回，scope=builtin）。
  const globalServers = globalLsp?.servers ?? {};
  const projectServers = projectLsp?.servers ?? {};
  const mergedServers: Record<string, LspServerConfig> = { ...globalServers };
  const scopeById: Record<string, ConfigScope> = {};
  for (const id of Object.keys(globalServers)) scopeById[id] = "user";
  for (const [id, patch] of Object.entries(projectServers)) {
    mergedServers[id] = { ...(mergedServers[id] ?? {}), ...patch };
    scopeById[id] = "project";
  }

  for (const [id, raw] of Object.entries(mergedServers)) {
    const builtin = BUILTIN_LSP_SERVER_IDS.has(id);
    const scope = scopeById[id] ?? "user";
    const enabled = raw.enabled ?? true;
    // enabled:false 表示保留配置但不启用。内置 server 需记录其 id，让 catalog 构造默认
    // 列表时跳过（否则会被未覆盖内置的补回逻辑重新加回，禁用失效）；自定义 server 直接丢弃。
    if (!enabled) {
      if (builtin) disabledBuiltins.set(id, scope);
      continue;
    }

    // env 走 ${env:VAR} 插值（复用 provider headers/body 的同一套受限插值）。
    let env: Record<string, string> = {};
    if (raw.env) {
      const { value, warnings } = interpolateEnvVars(raw.env, `lsp.servers.${id}.env`);
      for (const w of warnings) console.warn(`[config] ${w.message}`);
      env = value as Record<string, string>;
    }

    // initializationOptions 允许嵌套结构，递归插值其中的字符串。
    let initialization: Record<string, unknown> | undefined;
    if (raw.initialization) {
      const { value } = interpolateEnvVars(raw.initialization, `lsp.servers.${id}.initialization`);
      initialization = value;
    }

    servers.push({
      id,
      enabled: true,
      ...(raw.command ? { command: raw.command } : {}),
      args: raw.args ? [...raw.args] : [],
      // 内置 server 的 extensions 由 catalog 提供；自定义 server schema 已保证非空。
      extensions: raw.extensions ? [...raw.extensions] : [],
      env,
      ...(initialization ? { initialization } : {}),
      builtin,
      scope,
    });
  }

  return {
    servers,
    disabledBuiltins: [...disabledBuiltins.entries()].map(([id, scope]) => ({ id, scope })),
  };
}

/** 把每个合并后的 ProviderConfig 解析成运行时 ResolvedProviderConfig。 */
function resolveProviders(merged: MergedConfig, authPath: string | undefined, quiet: boolean): Record<string, ResolvedProviderConfig> {
  const result: Record<string, ResolvedProviderConfig> = {};

  for (const [id, provider] of Object.entries(merged.providers)) {
    const catalog = getCatalogProvider(id);
    const isCustomProvider = !catalog;

    // 自定义 provider 必须显式提供 api 和 baseURL（catalog 没给默认值）。
    if (isCustomProvider) {
      if (!provider.api) {
        throw new WarpcodeError(
          `providers.${id}: custom provider must declare "api" (e.g. "openai-compatible").`,
        );
      }
      if (!provider.baseURL) {
        throw new WarpcodeError(
          `providers.${id}: custom provider must declare "baseURL".`,
        );
      }
    }

    // 解析 {env:VAR} 插值（headers/body），缺失变量替空串并 warn。
    let headers: Record<string, string> = {};
    let body: Record<string, unknown> = {};
    if (provider.request) {
      if (provider.request.headers) {
        const { value, warnings } = interpolateEnvVars(provider.request.headers, `providers.${id}.request.headers`);
        headers = value as Record<string, string>;
        for (const w of warnings) console.warn(`[config] ${w.message}`);
      }
      if (provider.request.body) {
        const { value, warnings } = interpolateEnvVars(provider.request.body, `providers.${id}.request.body`);
        body = value;
        for (const w of warnings) console.warn(`[config] ${w.message}`);
      }
    }

    // keyless 判定：catalog 显式 env=[]（如 ollama）且用户未追加 env。
    const effectiveEnv = provider.env ?? [];
    const keyless = !!catalog && catalog.env.length === 0 && effectiveEnv.length === 0;
    const credential = resolveCredential(id, effectiveEnv, keyless, authPath);

    if (credential.missingCredential && !quiet) {
      console.info(
        `[config] provider "${id}" has no credential, skipped.` +
        ` Set a key via \`warpcode config set-key ${id}\`, the VSCode settings page,` +
        ` or ${effectiveEnv[0] ?? `WARPCODE_API_KEY_${id.toUpperCase()}`}.`,
      );
    }

    // 规范化 models：确保每个模型有 limit 对象（catalog 已填，patch 合并后兜底）。
    const models: ResolvedProviderConfig["models"] = {};
    for (const [alias, model] of Object.entries(provider.models ?? {})) {
      models[alias] = {
        ...(model.id !== undefined ? { id: model.id } : {}),
        ...(model.name !== undefined ? { name: model.name } : {}),
        limit: { context: model.limit?.context, input: model.limit?.input, output: model.limit?.output },
      };
    }

    result[id] = {
      id,
      name: provider.name ?? catalog?.name ?? id,
      api: provider.api ?? "openai-compatible",
      baseURL: provider.baseURL ?? catalog!.baseURL,
      headers,
      body,
      models,
      ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
      missingCredential: credential.missingCredential,
      keyless,
      contextWindowOverride: merged.runtime?.contextWindow ?? null,
    };
  }

  return result;
}

/**
 * 把合并后的 ReferenceConfig 归一为 ResolvedReference（v1.2.2）。
 *
 * 主要做：
 * - local/git 形态分支处理
 * - description / hidden 缺省值填充
 * - git branch 兜底（schema 已默认 "main"，这里再守一道）
 *
 * 不做：
 * - path 不在 loader 阶段 resolve（留到 ReferenceService 启动时），避免启动卡文件系统探测
 * - URL 不做 git 探测，ReferenceService.materializeGitRef() 会做并报告错误
 */
function resolveReferences(refs: ReferenceConfig[] | undefined): ResolvedReference[] {
  if (!refs || refs.length === 0) return [];
  return refs.map((ref) => {
    if (ref.type === "local") {
      return {
        name: ref.name,
        type: "local",
        path: ref.path,
        description: ref.description ?? null,
        hidden: ref.hidden ?? false,
      };
    }
    return {
      name: ref.name,
      type: "git",
      url: ref.url,
      branch: ref.branch ?? "main",
      description: ref.description ?? null,
      hidden: ref.hidden ?? false,
    };
  });
}

/** 校验所有 model 引用都能解析到已知 provider（凭证惰性失败，到真正使用时才抛）。 */
function validateModelRefs(config: ResolvedConfig): void {
  const refs: Array<{ ref: string; where: string }> = [];
  if (config.model) refs.push({ ref: config.model, where: "model" });
  for (const [name, agent] of Object.entries(config.agents)) {
    refs.push({ ref: agent.model, where: `agents.${name}.model` });
  }

  for (const { ref, where } of refs) {
    const { providerId } = parseModelRef(ref, where);
    if (!config.providers[providerId]) {
      throw new WarpcodeError(
        `${where} references unknown provider "${providerId}".`,
        { hint: `Declare it under "providers" in warpcode.jsonc.` },
      );
    }
  }
}

/**
 * 环境变量标量覆盖（§8.3）。
 *
 * 只支持一组明确映射，不做通用 WARPCODE_X_Y 路径映射。这些变量是新设计的一部分
 * （临时切模型、CI 注入），不是对旧变量名的兼容。
 */
function applyEnvOverrides(merged: MergedConfig): void {
  const env = process.env;

  if (env.WARPCODE_MODEL?.trim()) {
    merged.model = env.WARPCODE_MODEL.trim();
  }

  if (env.WARPCODE_DISABLE_MEMORY === "1") merged.features.memory = false;
  if (env.WARPCODE_DISABLE_TODO === "1") merged.features.todo = false;
  if (env.WARPCODE_DISABLE_HOOKS === "1") merged.features.hooks = false;
  if (env.WARPCODE_DISABLE_PROJECT_INSTRUCTIONS === "1") merged.features.projectInstructions = false;
  if (env.WARPCODE_DISABLE_LSP === "1") merged.features.lsp = false;
  if (env.WARPCODE_DISABLE_PROJECT_INDEX === "1") merged.features.projectIndex = false;
  if (env.WARPCODE_DISABLE_PROJECT_OVERVIEW === "1") merged.features.projectOverview = false;
  if (env.WARPCODE_DISABLE_LSP_DIAGNOSTICS === "1") merged.features.lspDiagnostics = false;
  if (env.WARPCODE_DISABLE_REFERENCES === "1") merged.features.references = false;

  if (env.WARPCODE_CONTEXT_WINDOW?.trim()) {
    const n = parseInt(env.WARPCODE_CONTEXT_WINDOW, 10);
    if (!Number.isFinite(n) || n <= 0) {
      throw new WarpcodeError(`WARPCODE_CONTEXT_WINDOW must be a positive number, got "${env.WARPCODE_CONTEXT_WINDOW}".`);
    }
    merged.runtime.contextWindow = n;
  }

  if (env.WARPCODE_SHELL?.trim()) {
    const shell = env.WARPCODE_SHELL.trim();
    const allowed = ["auto", "bash", "git-bash", "wsl", "powershell"];
    if (!allowed.includes(shell)) {
      throw new WarpcodeError(`WARPCODE_SHELL must be one of ${allowed.join(", ")}, got "${shell}".`);
    }
    merged.runtime.shell = shell as MergedConfig["runtime"]["shell"];
  }

  if (env.WARPCODE_CONTEXT_DEBUG === "1") merged.runtime.contextDebug = true;
}

/** context window 兜底值，供外部模块引用。 */
export { FALLBACK_CONTEXT_WINDOW };
