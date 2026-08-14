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
import { PROVIDER_ID_PATTERN } from "./types.js";
import type {
  Config,
  ConfigValidationError,
  FeaturesConfig,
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
] as const;

const PROVIDER_FIELDS = ["name", "api", "baseURL", "env", "request", "models"] as const;
const MODEL_FIELDS = ["id", "name", "limit"] as const;
const LIMIT_FIELDS = ["context", "input", "output"] as const;
const REQUEST_FIELDS = ["headers", "body"] as const;
const FEATURES_FIELDS = ["memory", "todo", "hooks", "projectInstructions", "webSearch"] as const;
const RUNTIME_FIELDS = ["contextWindow", "shell", "contextDebug"] as const;
const AGENT_FIELDS = ["model"] as const;
const WEB_SEARCH_FIELDS = ["provider", "baseURL", "credentialRef"] as const;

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

  return { config, errors };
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
