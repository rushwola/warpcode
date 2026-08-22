/**
 * warpcode.jsonc 手写 schema 校验。
 *
 * 不引 zod/ajv——沿用 Warpcode 手写函数风格（与 permissions/config.ts、hooks/config.ts 一致）。
 *
 * 设计原则：
 * - **严格拒绝未知字段**：任何层级出现 schema 未定义的字段都报错（安全相关配置静默忽略
 *   拼写错误比启动失败更危险）。
 * - 错误带点分 JSON 路径（如 `providers.internal.baseURL`），供 CLI 报错和 VSCode
 *     高级编辑器实时标红。
 * - `validateConfig` 收集所有错误后返回（不遇到第一个就抛），方便设置页一次性展示；
 *   `assertValidConfig` 在错误非空时抛 {@link WarpcodeError}，供 loader 使用。
 * - `$schema` 是唯一允许的元字段，加载时忽略。
 */
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { WarpcodeError } from "../utils/errors.js";
import { parsePermissionConfig } from "../permissions/config.js";
import { BUILTIN_LSP_SERVER_IDS, PROVIDER_ID_PATTERN, REFERENCE_NAME_PATTERN } from "./types.js";
import { readReferences } from "../references/schema.js";
import type {
  Config,
  ConfigValidationError,
  FeaturesConfig,
  LspConfig,
  LspServerConfig,
  McpConfig,
  McpServerConfig,
  ProviderConfig,
  RuntimeConfig,
  ShellPreference,
  WebSearchConfig,
} from "./types.js";

const TOP_LEVEL_FIELDS = [
  "$schema",
  "model",
  "providers",
  "agents",
  "permissions",
  "features",
  "runtime",
  "webSearch",
  "mcp",
  "lsp",
  "references",
] as const;

const PROVIDER_FIELDS = ["name", "api", "baseURL", "env", "request", "models"] as const;
const MODEL_FIELDS = ["id", "name", "limit"] as const;
const LIMIT_FIELDS = ["context", "input", "output"] as const;
const REQUEST_FIELDS = ["headers", "body"] as const;
const FEATURES_FIELDS = [
  "memory",
  "todo",
  "hooks",
  "projectInstructions",
  "webSearch",
  "lsp",
  "projectIndex",
  "projectOverview",
  "lspDiagnostics",
  "references",
] as const;
const RUNTIME_FIELDS = ["contextWindow", "shell", "contextDebug"] as const;
const AGENT_FIELDS = ["model"] as const;
const WEB_SEARCH_FIELDS = ["provider", "baseURL", "credentialRef"] as const;
const MCP_FIELDS = ["servers", "runtime"] as const;
const LSP_FIELDS = ["servers"] as const;
const LSP_SERVER_FIELDS = ["enabled", "command", "args", "extensions", "env", "initialization"] as const;
const MCP_STDIO_FIELDS = ["transport", "command", "args", "env", "cwd", "enabled"] as const;
const MCP_HTTP_FIELDS = ["transport", "url", "headers", "enabled", "oauth"] as const;
const MCP_OAUTH_FIELDS = ["clientId", "callbackPort", "authServerMetadataUrl"] as const;
const MCP_RUNTIME_FIELDS = ["deferThreshold", "deferToolCountCap"] as const;

const SHELL_VALUES: ShellPreference[] = ["auto", "bash", "git-bash", "wsl", "powershell"];
const PROVIDER_APIS = ["openai-compatible"] as const;

/**
 * 校验一个已解析的 JSONC 值是否为合法 Config。
 *
 * @returns 收窄后的 config（部分字段仍可能为 undefined，由 merge 填默认值）+ 错误列表。
 */
export function validateConfig(raw: unknown): { config: Config; errors: ConfigValidationError[] } {
  const errors: ConfigValidationError[] = [];
  const config: Config = {};

  if (!isRecord(raw)) {
    errors.push({ path: "", message: "expected a JSON object" });
    return { config, errors };
  }

  rejectUnknownFields(raw, TOP_LEVEL_FIELDS, "", errors);

  // $schema 唯一元字段，忽略。
  if (raw.$schema !== undefined && typeof raw.$schema !== "string") {
    errors.push({ path: "$schema", message: "expected a string" });
  }

  if (raw.model !== undefined) {
    if (typeof raw.model !== "string" || raw.model.trim() === "") {
      errors.push({ path: "model", message: "expected a non-empty string" });
    } else if (!raw.model.includes("/")) {
      errors.push({ path: "model", message: `expected "provider/model" form, got "${raw.model}"` });
    } else {
      config.model = raw.model;
    }
  }

  if (raw.providers !== undefined) {
    config.providers = readProviders(raw.providers, errors);
  }

  if (raw.agents !== undefined) {
    config.agents = readAgents(raw.agents, errors);
  }

  if (raw.permissions !== undefined) {
    // permissions 复用 permissions/config.ts 的纯解析器；它抛 WarpcodeError，这里转成校验错误。
    try {
      config.permissions = parsePermissionConfig(raw.permissions, "permissions");
    } catch (error) {
      errors.push({
        path: "permissions",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (raw.features !== undefined) {
    config.features = readFeatures(raw.features, errors);
  }

  if (raw.runtime !== undefined) {
    config.runtime = readRuntime(raw.runtime, errors);
  }

  if (raw.webSearch !== undefined) {
    config.webSearch = readWebSearch(raw.webSearch, errors);
  }

  if (raw.mcp !== undefined) {
    config.mcp = readMcp(raw.mcp, errors);
  }

  if (raw.lsp !== undefined) {
    config.lsp = readLsp(raw.lsp, errors);
  }

  if (raw.references !== undefined) {
    config.references = readReferences(raw.references, errors);
  }

  return { config, errors };
}

/** 校验并读取 lsp 段（servers map：内置 partial 覆盖或自定义 server）。 */
function readLsp(value: unknown, errors: ConfigValidationError[]): LspConfig | undefined {
  if (!isRecord(value)) {
    errors.push({ path: "lsp", message: "expected an object" });
    return undefined;
  }

  rejectUnknownFields(value, LSP_FIELDS, "lsp", errors);
  const config: LspConfig = { servers: {} };

  if (value.servers !== undefined) {
    if (!isRecord(value.servers)) {
      errors.push({ path: "lsp.servers", message: "expected an object" });
    } else {
      for (const [id, rawServer] of Object.entries(value.servers)) {
        const path = `lsp.servers.${id}`;
        if (id.trim() === "") {
          errors.push({ path, message: "server id must be non-empty" });
          continue;
        }
        const server = readLspServer(rawServer, path, id, errors);
        if (server) config.servers![id] = server;
      }
    }
  }

  return config;
}

/** 校验单个 LSP server：内置 id 可 partial 覆盖；未知 id 成为自定义 server，必须有 command + extensions。 */
function readLspServer(value: unknown, path: string, id: string, errors: ConfigValidationError[]): LspServerConfig | undefined {
  if (!isRecord(value)) {
    errors.push({ path, message: "expected an object" });
    return undefined;
  }
  rejectUnknownFields(value, LSP_SERVER_FIELDS, path, errors);

  const config: LspServerConfig = {};
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") errors.push({ path: `${path}.enabled`, message: "expected a boolean" });
    else config.enabled = value.enabled;
  }
  if (value.command !== undefined) {
    if (typeof value.command !== "string" || value.command.trim() === "") {
      errors.push({ path: `${path}.command`, message: "expected a non-empty string" });
    } else config.command = value.command;
  }
  if (value.args !== undefined) {
    if (!Array.isArray(value.args) || !value.args.every((a) => typeof a === "string")) {
      errors.push({ path: `${path}.args`, message: "expected an array of strings" });
    } else config.args = value.args;
  }
  if (value.extensions !== undefined) {
    if (!Array.isArray(value.extensions) || !value.extensions.every((a) => typeof a === "string")) {
      errors.push({ path: `${path}.extensions`, message: "expected an array of strings" });
    } else config.extensions = value.extensions;
  }
  if (value.env !== undefined) {
    if (!isRecord(value.env) || !Object.values(value.env).every((v) => typeof v === "string")) {
      errors.push({ path: `${path}.env`, message: "expected an object of string values" });
    } else config.env = value.env as Record<string, string>;
  }
  if (value.initialization !== undefined) {
    if (!isRecord(value.initialization)) {
      errors.push({ path: `${path}.initialization`, message: "expected an object" });
    } else config.initialization = value.initialization;
  }

  // 自定义 server（catalog 无同名 id）：必须提供 command + extensions，否则无法路由/启动。
  const isBuiltin = BUILTIN_LSP_SERVER_IDS.has(id);
  if (!isBuiltin) {
    if (!config.command) errors.push({ path, message: `custom LSP server "${id}" requires a non-empty "command"` });
    if (!config.extensions || config.extensions.length === 0) {
      errors.push({ path, message: `custom LSP server "${id}" requires a non-empty "extensions" array` });
    }
  }
  return config;
}

/** 校验并读取 mcp 段（servers map + runtime 阈值）。 */
function readMcp(value: unknown, errors: ConfigValidationError[]): McpConfig | undefined {
  if (!isRecord(value)) {
    errors.push({ path: "mcp", message: "expected an object" });
    return undefined;
  }

  rejectUnknownFields(value, MCP_FIELDS, "mcp", errors);
  const config: McpConfig = { servers: {} };

  if (value.servers !== undefined) {
    if (!isRecord(value.servers)) {
      errors.push({ path: "mcp.servers", message: "expected an object" });
    } else {
      for (const [id, rawServer] of Object.entries(value.servers)) {
        const path = `mcp.servers.${id}`;
        if (id.trim() === "") {
          errors.push({ path, message: "server id must be non-empty" });
          continue;
        }
        const server = readMcpServer(rawServer, path, errors);
        if (server) config.servers[id] = server;
      }
    }
  }

  if (value.runtime !== undefined) {
    config.runtime = readMcpRuntime(value.runtime, errors);
  }

  return config;
}

/** 校验单个 MCP server（stdio/http 判别联合）。 */
function readMcpServer(
  raw: unknown,
  path: string,
  errors: ConfigValidationError[],
): McpServerConfig | undefined {
  if (!isRecord(raw)) {
    errors.push({ path, message: "expected an object" });
    return undefined;
  }

  // transport 可选：写了就按它走，没写则像 .mcp.json 一样按字段推断
  // （有 command 即 stdio，有 url 即 http）。这样从 .mcp.json 原样粘一个
  // server 条目进 warpcode.jsonc 也能直接用，无需补 transport。
  let transport: "stdio" | "http";
  if (raw.transport === "stdio" || raw.transport === "http") {
    transport = raw.transport;
  } else if (raw.transport === undefined) {
    const hasCommand = typeof raw.command === "string" && raw.command.trim() !== "";
    const hasUrl = typeof raw.url === "string" && raw.url.trim() !== "";
    if (hasCommand === hasUrl) {
      errors.push({
        path,
        message:
          "must declare exactly one of \"command\" (stdio) or \"url\" (http), or set \"transport\" explicitly",
      });
      return undefined;
    }
    transport = hasCommand ? "stdio" : "http";
  } else {
    errors.push({
      path: `${path}.transport`,
      message: "expected \"stdio\" or \"http\"",
    });
    return undefined;
  }

  if (transport === "stdio") {
    rejectUnknownFields(raw, MCP_STDIO_FIELDS, path, errors);
    if (typeof raw.command !== "string" || raw.command.trim() === "") {
      errors.push({ path: `${path}.command`, message: "expected a non-empty string" });
      return undefined;
    }
    const server: Extract<McpServerConfig, { transport: "stdio" }> = {
      transport: "stdio",
      command: raw.command,
    };
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== "string")) {
        errors.push({ path: `${path}.args`, message: "expected an array of strings" });
      } else {
        server.args = raw.args as string[];
      }
    }
    if (raw.env !== undefined) {
      if (!isStringMap(raw.env)) {
        errors.push({ path: `${path}.env`, message: "expected an object of string values" });
      } else {
        server.env = raw.env;
      }
    }
    if (raw.cwd !== undefined) {
      if (typeof raw.cwd !== "string" || raw.cwd.trim() === "") {
        errors.push({ path: `${path}.cwd`, message: "expected a non-empty string" });
      } else {
        server.cwd = raw.cwd;
      }
    }
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled !== "boolean") {
        errors.push({ path: `${path}.enabled`, message: "expected a boolean" });
      } else {
        server.enabled = raw.enabled;
      }
    }
    return server;
  }

  // http
  rejectUnknownFields(raw, MCP_HTTP_FIELDS, path, errors);
  if (typeof raw.url !== "string" || raw.url.trim() === "") {
    errors.push({ path: `${path}.url`, message: "expected a non-empty string" });
    return undefined;
  }
  const server: Extract<McpServerConfig, { transport: "http" }> = {
    transport: "http",
    url: raw.url,
  };
  if (raw.headers !== undefined) {
    if (!isStringMap(raw.headers)) {
      errors.push({ path: `${path}.headers`, message: "expected an object of string values" });
    } else {
      server.headers = raw.headers;
    }
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      errors.push({ path: `${path}.enabled`, message: "expected a boolean" });
    } else {
      server.enabled = raw.enabled;
    }
  }
  if (raw.oauth !== undefined) {
    if (!isRecord(raw.oauth)) {
      errors.push({ path: `${path}.oauth`, message: "expected an object" });
    } else {
      rejectUnknownFields(raw.oauth, MCP_OAUTH_FIELDS, `${path}.oauth`, errors);
      const oauth: NonNullable<Extract<McpServerConfig, { transport: "http" }>["oauth"]> = {};
      if (raw.oauth.clientId !== undefined) {
        if (typeof raw.oauth.clientId !== "string" || raw.oauth.clientId.trim() === "") {
          errors.push({ path: `${path}.oauth.clientId`, message: "expected a non-empty string" });
        } else {
          oauth.clientId = raw.oauth.clientId;
        }
      }
      if (raw.oauth.callbackPort !== undefined) {
        if (typeof raw.oauth.callbackPort !== "number" || !Number.isInteger(raw.oauth.callbackPort)) {
          errors.push({ path: `${path}.oauth.callbackPort`, message: "expected an integer port" });
        } else {
          oauth.callbackPort = raw.oauth.callbackPort;
        }
      }
      if (raw.oauth.authServerMetadataUrl !== undefined) {
        if (typeof raw.oauth.authServerMetadataUrl !== "string" || raw.oauth.authServerMetadataUrl.trim() === "") {
          errors.push({ path: `${path}.oauth.authServerMetadataUrl`, message: "expected a non-empty string" });
        } else {
          oauth.authServerMetadataUrl = raw.oauth.authServerMetadataUrl;
        }
      }
      server.oauth = oauth;
    }
  }
  return server;
}

/** 校验 mcp.runtime 自适应阈值。 */
function readMcpRuntime(
  value: unknown,
  errors: ConfigValidationError[],
): McpConfig["runtime"] {
  if (!isRecord(value)) {
    errors.push({ path: "mcp.runtime", message: "expected an object" });
    return undefined;
  }
  rejectUnknownFields(value, MCP_RUNTIME_FIELDS, "mcp.runtime", errors);
  const runtime: { deferThreshold?: number; deferToolCountCap?: number } = {};

  for (const key of MCP_RUNTIME_FIELDS) {
    if (value[key] === undefined) continue;
    // 允许 -1（关闭该维度）、0（仅 deferThreshold：强制全部 defer）、正整数。
    if (
      typeof value[key] !== "number"
      || !Number.isInteger(value[key])
      || (value[key] < -1 || value[key] === -0)
      || (key === "deferToolCountCap" && value[key] === 0)
    ) {
      errors.push({
        path: `mcp.runtime.${key}`,
        message: "expected -1, 0 (deferThreshold only), or a positive integer",
      });
    } else {
      runtime[key] = value[key];
    }
  }

  return runtime;
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((v) => typeof v === "string");
}

/** loader 用：有错误就抛聚合的 WarpcodeError。 */
export function assertValidConfig(raw: unknown): Config {
  const { config, errors } = validateConfig(raw);
  if (errors.length > 0) {
    const details = errors.map((e) => `  - ${e.path ? `${e.path}: ` : ""}${e.message}`).join("\n");
    throw new WarpcodeError(`Invalid warpcode.jsonc:\n${details}`, {
      hint: "Fix the listed fields and restart Warpcode.",
    });
  }
  return config;
}

function readProviders(value: unknown, errors: ConfigValidationError[]): Config["providers"] {
  if (!isRecord(value)) {
    errors.push({ path: "providers", message: "expected an object" });
    return undefined;
  }

  const providers: Record<string, ProviderConfig> = {};
  for (const [id, rawProvider] of Object.entries(value)) {
    const path = `providers.${id}`;

    if (!PROVIDER_ID_PATTERN.test(id)) {
      errors.push({
        path,
        message: `provider id must match ${PROVIDER_ID_PATTERN} (lowercase letters, digits, hyphens)`,
      });
      continue;
    }

    if (!isRecord(rawProvider)) {
      errors.push({ path, message: "expected an object" });
      continue;
    }

    rejectUnknownFields(rawProvider, PROVIDER_FIELDS, path, errors);
    const provider: ProviderConfig = {};

    if (rawProvider.name !== undefined) {
      if (typeof rawProvider.name !== "string" || rawProvider.name.trim() === "") {
        errors.push({ path: `${path}.name`, message: "expected a non-empty string" });
      } else {
        provider.name = rawProvider.name;
      }
    }

    if (rawProvider.api !== undefined) {
      if (typeof rawProvider.api !== "string" || !(PROVIDER_APIS as readonly string[]).includes(rawProvider.api)) {
        errors.push({
          path: `${path}.api`,
          message: `expected one of ${PROVIDER_APIS.join(", ")}`,
        });
      } else {
        provider.api = rawProvider.api as ProviderConfig["api"];
      }
    }

    if (rawProvider.baseURL !== undefined) {
      if (typeof rawProvider.baseURL !== "string" || rawProvider.baseURL.trim() === "") {
        errors.push({ path: `${path}.baseURL`, message: "expected a non-empty string" });
      } else {
        provider.baseURL = rawProvider.baseURL;
      }
    }

    if (rawProvider.env !== undefined) {
      if (!Array.isArray(rawProvider.env) || rawProvider.env.some((v) => typeof v !== "string" || v.trim() === "")) {
        errors.push({ path: `${path}.env`, message: "expected an array of non-empty strings" });
      } else {
        provider.env = rawProvider.env as string[];
      }
    }

    if (rawProvider.request !== undefined) {
      provider.request = readRequest(rawProvider.request, `${path}.request`, errors);
    }

    if (rawProvider.models !== undefined) {
      provider.models = readModels(rawProvider.models, `${path}.models`, errors);
    }

    providers[id] = provider;
  }

  return providers;
}

function readRequest(value: unknown, path: string, errors: ConfigValidationError[]): ProviderConfig["request"] {
  if (!isRecord(value)) {
    errors.push({ path, message: "expected an object" });
    return undefined;
  }

  rejectUnknownFields(value, REQUEST_FIELDS, path, errors);
  const request: NonNullable<ProviderConfig["request"]> = {};

  if (value.headers !== undefined) {
    if (!isRecord(value.headers) || Object.values(value.headers).some((v) => typeof v !== "string")) {
      errors.push({ path: `${path}.headers`, message: "expected an object of string values" });
    } else {
      request.headers = value.headers as Record<string, string>;
    }
  }

  if (value.body !== undefined) {
    if (!isRecord(value.body)) {
      errors.push({ path: `${path}.body`, message: "expected an object" });
    } else {
      request.body = value.body;
    }
  }

  return request;
}

function readModels(
  value: unknown,
  path: string,
  errors: ConfigValidationError[],
): ProviderConfig["models"] {
  if (!isRecord(value)) {
    errors.push({ path, message: "expected an object" });
    return undefined;
  }

  const models: Record<string, NonNullable<ProviderConfig["models"]>[string]> = {};
  for (const [alias, rawModel] of Object.entries(value)) {
    const modelPath = `${path}.${alias}`;
    if (!isRecord(rawModel)) {
      errors.push({ path: modelPath, message: "expected an object" });
      continue;
    }

    rejectUnknownFields(rawModel, MODEL_FIELDS, modelPath, errors);
    const model: NonNullable<ProviderConfig["models"]>[string] = {};

    if (rawModel.id !== undefined) {
      if (typeof rawModel.id !== "string" || rawModel.id.trim() === "") {
        errors.push({ path: `${modelPath}.id`, message: "expected a non-empty string" });
      } else {
        model.id = rawModel.id;
      }
    }

    if (rawModel.name !== undefined) {
      if (typeof rawModel.name !== "string" || rawModel.name.trim() === "") {
        errors.push({ path: `${modelPath}.name`, message: "expected a non-empty string" });
      } else {
        model.name = rawModel.name;
      }
    }

    if (rawModel.limit !== undefined) {
      model.limit = readLimit(rawModel.limit, `${modelPath}.limit`, errors);
    }

    models[alias] = model;
  }

  return models;
}

function readLimit(
  value: unknown,
  path: string,
  errors: ConfigValidationError[],
): { context?: number; input?: number; output?: number } | undefined {
  if (!isRecord(value)) {
    errors.push({ path, message: "expected an object" });
    return undefined;
  }

  rejectUnknownFields(value, LIMIT_FIELDS, path, errors);
  const limit: { context?: number; input?: number; output?: number } = {};

  for (const key of LIMIT_FIELDS) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== "number" || !Number.isFinite(value[key]) || value[key] <= 0) {
        errors.push({ path: `${path}.${key}`, message: "expected a positive number" });
      } else {
        limit[key] = value[key];
      }
    }
  }

  return limit;
}

function readAgents(value: unknown, errors: ConfigValidationError[]): Config["agents"] {
  if (!isRecord(value)) {
    errors.push({ path: "agents", message: "expected an object" });
    return undefined;
  }

  const agents: Config["agents"] = {};
  for (const [name, rawAgent] of Object.entries(value)) {
    const path = `agents.${name}`;
    if (!isRecord(rawAgent)) {
      errors.push({ path, message: "expected an object" });
      continue;
    }

    rejectUnknownFields(rawAgent, AGENT_FIELDS, path, errors);

    if (typeof rawAgent.model !== "string" || rawAgent.model.trim() === "") {
      errors.push({ path: `${path}.model`, message: "expected a non-empty string" });
    } else if (!rawAgent.model.includes("/")) {
      errors.push({ path: `${path}.model`, message: `expected "provider/model" form, got "${rawAgent.model}"` });
    } else {
      agents[name] = { model: rawAgent.model };
    }
  }

  return agents;
}

function readFeatures(value: unknown, errors: ConfigValidationError[]): Config["features"] {
  if (!isRecord(value)) {
    errors.push({ path: "features", message: "expected an object" });
    return undefined;
  }

  rejectUnknownFields(value, FEATURES_FIELDS, "features", errors);
  const features: Partial<FeaturesConfig> = {};

  for (const key of FEATURES_FIELDS) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== "boolean") {
        errors.push({ path: `features.${key}`, message: "expected a boolean" });
      } else {
        features[key] = value[key];
      }
    }
  }

  return features;
}

function readRuntime(value: unknown, errors: ConfigValidationError[]): Config["runtime"] {
  if (!isRecord(value)) {
    errors.push({ path: "runtime", message: "expected an object" });
    return undefined;
  }

  rejectUnknownFields(value, RUNTIME_FIELDS, "runtime", errors);
  const runtime: Partial<RuntimeConfig> = {};

  if (value.contextWindow !== undefined) {
    if (value.contextWindow === null) {
      runtime.contextWindow = null;
    } else if (
      typeof value.contextWindow !== "number"
      || !Number.isFinite(value.contextWindow)
      || value.contextWindow <= 0
    ) {
      errors.push({ path: "runtime.contextWindow", message: "expected a positive number or null" });
    } else {
      runtime.contextWindow = value.contextWindow;
    }
  }

  if (value.shell !== undefined) {
    if (typeof value.shell !== "string" || !(SHELL_VALUES as string[]).includes(value.shell)) {
      errors.push({
        path: "runtime.shell",
        message: `expected one of ${SHELL_VALUES.join(", ")}`,
      });
    } else {
      runtime.shell = value.shell as ShellPreference;
    }
  }

  if (value.contextDebug !== undefined) {
    if (typeof value.contextDebug !== "boolean") {
      errors.push({ path: "runtime.contextDebug", message: "expected a boolean" });
    } else {
      runtime.contextDebug = value.contextDebug;
    }
  }

  return runtime;
}

function readWebSearch(value: unknown, errors: ConfigValidationError[]): WebSearchConfig | undefined {
  if (!isRecord(value)) {
    errors.push({ path: "webSearch", message: "expected an object" });
    return undefined;
  }

  rejectUnknownFields(value, WEB_SEARCH_FIELDS, "webSearch", errors);

  const SEARCH_PROVIDERS = ["tavily", "custom"] as const;
  if (
    typeof value.provider !== "string"
    || !(SEARCH_PROVIDERS as readonly string[]).includes(value.provider)
  ) {
    errors.push({
      path: "webSearch.provider",
      message: `expected one of ${SEARCH_PROVIDERS.join(", ")}`,
    });
    return undefined;
  }

  const config: WebSearchConfig = {
    provider: value.provider as WebSearchConfig["provider"],
  };

  if (value.baseURL !== undefined) {
    if (typeof value.baseURL !== "string" || value.baseURL.trim() === "") {
      errors.push({ path: "webSearch.baseURL", message: "expected a non-empty string" });
    } else {
      config.baseURL = value.baseURL;
    }
  }

  if (value.credentialRef !== undefined) {
    if (typeof value.credentialRef !== "string" || value.credentialRef.trim() === "") {
      errors.push({ path: "webSearch.credentialRef", message: "expected a non-empty string" });
    } else {
      config.credentialRef = value.credentialRef;
    }
  }

  return config;
}

/**
 * 校验并读取 references 数组（v1.2.2）。
 *
 * 实现已迁至 `src/references/schema.ts` 的 `readReferences`；本文件顶部已 import 调用。
 * 这里仅留文档占位，避免迁移被误以为是"未实现"。
 */

function rejectUnknownFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  pathPrefix: string,
  errors: ConfigValidationError[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      const location = pathPrefix ? `${pathPrefix}.${key}` : key;
      errors.push({
        path: location,
        message: `unknown field "${key}"${allowed.length ? ` (allowed: ${allowed.join(", ")})` : ""}`,
      });
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析 JSONC 文本（允许注释和尾逗号）。
 *
 * 与 JSON.parse 不同，jsonc-parser 是容错解析：即使有语法错误也会尽量返回部分结果，
 * 同时把错误收集到 errors 数组。这里遇到任何语法错误都直接抛——配置文件有语法错误
 * 时不应该"将错就错"地用部分结果启动。
 *
 * 错误信息带行列号：ParseError 只给 offset，需要自己数换行定位。
 */
export function parseJsonc(text: string, sourceLabel = "warpcode.jsonc"): unknown {
  const errors: ParseError[] = [];
  const result = parse(text, errors, { allowTrailingComma: true, disallowComments: false });

  if (errors.length > 0) {
    const details = errors
      .map((e) => {
        const { line, column } = offsetToLineColumn(text, e.offset);
        return `  - ${sourceLabel}:${line}:${column}: ${printParseErrorCode(e.error)}`;
      })
      .join("\n");
    throw new WarpcodeError(`Invalid JSONC in ${sourceLabel}:\n${details}`);
  }

  return result;
}

function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}
