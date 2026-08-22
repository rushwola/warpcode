/**
 * Runtime 配置 Facade。
 *
 * 设计文档 v0.21 §7.4：src/config/ 是内核模块，入口层（CLI/VSCode/TUI）不能直接 import。
 * 配置的所有读写都收口在本文件——形态参考 sessions.ts（独立于 AgentRuntime 的管理面操作）。
 *
 * - **读**：已有 runtime 实例时，入口直接读 `runtime.config`（AgentRuntime.config）。
 *   没有活 runtime 时（preflight/doctor/CLI `config show`）用 {@link getEffectiveConfig}。
 * - **写**：setCredential/unsetCredential/updateConfigField/initConfigTemplate 都是独立函数，
 *   因为首次启动 SetupForm / `warpcode config set-key` 发生在"还无法构造 runtime"的时刻
 *   （没有 model/key 就建不起 runtime），挂在实例上会形成死循环。
 * - **写后不热重载**：所有写方法只落盘，不回写活 runtime.config；UI/CLI 提示用户重启生效。
 *
 * 边界：entrypoints → src/runtime/config.ts（本文件）→ src/config/（loader/schema/auth/...）。
 * check:boundaries 强制入口层不能越过本 facade 直接 import src/config/。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser";

import { loadConfig } from "../config/loader.js";
import { parseJsonc, validateConfig } from "../config/schema.js";
import {
  setCredential as writeCredential,
  unsetCredential as removeCredential,
  listCredentialIds,
} from "../config/auth/store.js";
import { globalConfigPath, projectConfigPath } from "../config/paths.js";
export { globalConfigPath, projectConfigPath };
import { listCatalogProviders } from "../config/catalog/index.js";
import { writeConfigTemplate } from "../config/init.js";
import { WarpcodeError } from "../utils/errors.js";
import type {
  ConfigScope,
  ConfigValidationError,
  ProviderStatus,
  ResolvedConfig,
  SelectableModel,
} from "../config/types.js";

/**
 * 生成最小合法的 warpcode.jsonc 模板。
 *
 * 默认写项目级（`<workspace>/.warpcode/warpcode.jsonc`）；`global:true` 写全局级。
 * 已存在且未传 `force` 时抛错（幂等保护，不覆盖用户已有配置）。
 */
export function initConfigTemplate(
  workspace: string,
  options: { global?: boolean; force?: boolean } = {},
): string {
  const path = options.global ? globalConfigPath() : projectConfigPath(workspace);
  return writeConfigTemplate(path, options);
}

/**
 * 加载并返回当前生效的只读配置（catalog→全局→项目→env 合并后）。
 *
 * 用于 CLI `config show`、preflight/doctor 等"没有活 runtime"的场景。已有 runtime 实例时
 * 入口应直接读 `runtime.config`，不要重复调用本函数（会重新读盘合并）。
 */
export function getEffectiveConfig(workspace: string): ResolvedConfig {
  return loadConfig({ cwd: workspace });
}

/** 写入一个 api_key 凭证到 auth.json（强制 0600）。 */
export function setCredential(id: string, key: string): void {
  writeCredential(id, key);
}

/** 删除一个凭证；id 不存在时静默成功。 */
export function unsetCredential(id: string): void {
  removeCredential(id);
}

/** auth.json 可能因权限过宽/损坏而抛错；列出 provider 时不应因此整页空白。 */
function safeListCredentialIds(): string[] {
  try {
    return listCredentialIds();
  } catch {
    return [];
  }
}

/**
 * 容错读取某层 warpcode.jsonc 里声明的 provider id 集合。
 *
 * listProviders 要给每个 provider 标来源徽标（builtin/user/project），但 loadConfig 合并后
 * 会丢失来源信息。这里直接读两层原文做容错 parse（忽略语法/校验错误，参考 readRawModel），
 * 仅取 providers 这个 map 的 key。文件语法坏掉时返回空集合——届时所有 provider 回落为
 * builtin，用户修好配置后徽标恢复，不阻塞设置页渲染。
 */
function readProviderIds(workspace: string, scope: "project" | "global"): Set<string> {
  const text = readConfigText(workspace, scope);
  if (!text) return new Set();
  try {
    const parsed = parse(text);
    if (parsed && typeof parsed === "object") {
      const providers = (parsed as { providers?: unknown }).providers;
      if (providers && typeof providers === "object") {
        return new Set(Object.keys(providers as Record<string, unknown>));
      }
    }
  } catch {
    // 容错：坏配置不影响列表渲染。
  }
  return new Set();
}

/**
 * 列出所有 provider 及其凭证状态，供设置页 / `config show` 使用。
 *
 * 包含 catalog 内置 provider（即使用户没声明）、jsonc 里定义的自定义 provider，
 * 以及"只存在于 auth.json 的孤儿凭证"（先存 key、后定义 provider 的情形）。
 * loadConfig 抛错时降级为 catalog + 孤儿凭证，保证设置页在配置坏掉时仍可渲染。
 */
export function listProviders(workspace: string): ProviderStatus[] {
  // 来源徽标：容错读两层 jsonc 原文的 provider id 集合（合并后 config.providers 丢失来源）。
  // 项目层优先级高于全局层——同名 provider 在两层都存在时，徽标标 project（project 胜出）。
  const globalProviderIds = readProviderIds(workspace, "global");
  const projectProviderIds = readProviderIds(workspace, "project");
  const scopeOf = (id: string, builtin: boolean): ConfigScope => {
    if (projectProviderIds.has(id)) return "project";
    if (globalProviderIds.has(id)) return "user";
    return builtin ? "builtin" : "project";
  };

  // 设置页的核心用途之一就是"配置坏掉时进来修"——即使 loadConfig 因 model 引用非法、
  // schema 错误等抛异常，也必须回退到 catalog 内置 provider 列表让页面可渲染。
  // 用户自定义 provider 在降级状态下不显示（无法解析），可在修复配置后恢复。
  let config: ResolvedConfig;
  try {
    // quiet：listProviders 自身会回传凭证状态，不需要 loader 再往 stderr 打一遍 info。
    config = loadConfig({ cwd: workspace, quiet: true });
  } catch {
    const rows = listCatalogProviders().map((p) => ({
      id: p.id,
      name: p.name,
      baseURL: p.baseURL,
      // env=[]（如 ollama）是本地无 key provider，恒为可用；其余降级状态下不臆测凭证。
      hasCredential: p.env.length === 0,
      builtin: true,
      scope: scopeOf(p.id, true),
      keyless: p.env.length === 0,
      orphan: false,
    }));
    // 降级状态（配置坏掉）下也把孤儿凭证列出来，让用户仍能查看/删除已存的 key。
    const known = new Set(rows.map((r) => r.id));
    for (const id of safeListCredentialIds()) {
      if (known.has(id)) continue;
      rows.push({ id, name: id, baseURL: "", hasCredential: true, builtin: false, scope: "builtin", keyless: false, orphan: true });
    }
    return rows;
  }
  const builtinIds = new Set(listCatalogProviders().map((p) => p.id));
  const rows = Object.entries(config.providers).map(([id, provider]) => {
    const builtin = builtinIds.has(id);
    return {
      id,
      name: provider.name,
      baseURL: provider.baseURL,
      hasCredential: !provider.missingCredential,
      builtin,
      scope: scopeOf(id, builtin),
      keyless: provider.keyless,
      orphan: false,
    };
  });
  // 补上"只存在于 auth.json、尚未在任何 jsonc/catalog 里定义"的凭证：用户可以先存 key，
  // 以后再定义 provider。没有这些行，用户在 Credentials tab 新增的孤儿凭证保存后就消失了，
  // 无法再次查看或删除。标记 orphan:true——只有 Credentials tab 展示它们，Project config
  // tab 会过滤掉（它们不是真实定义的厂商，没有 baseURL，不在 jsonc 里）。
  const knownIds = new Set(rows.map((r) => r.id));
  for (const id of safeListCredentialIds()) {
    if (knownIds.has(id)) continue;
    rows.push({ id, name: id, baseURL: "", hasCredential: true, builtin: false, scope: "builtin", keyless: false, orphan: true });
  }
  return rows;
}

/**
 * 列出 chat 头部模型选择器可挑选的模型。
 *
 * 来源：catalog 内置模型 + jsonc `providers.<id>.models` 声明的模型，再并上当前生效的
 * 默认模型（即使它没显式声明也保证出现，避免"当前用的模型不在列表里"）。
 *
 * 去重键是 `providerId + 上游模型 id`，而不是 ref 字符串。考虑这种配置：
 *   models: { "doubao-...": { id: "Doubao-..." } }
 *   model: "ark/Doubao-..."        // 裸写了上游 id 而非别名
 * 别名条目和默认条目指向同一个上游模型，按 ref 去重会在下拉里出现两次。这里改为：
 * 默认 modelId 若命中某声明模型的别名或其 `id`，就折叠进该条目（以别名 ref 为规范引用，
 * 选中后还能让声明的 limit 生效）；都没命中才作为独立条目追加。
 *
 * 缺凭证的 provider 的模型也会列出，但 hasCredential=false，UI 据此禁用或提示去设置 key。
 * loadConfig 抛错（配置坏掉）时返回空数组：此时 chat 本身也起不来，设置页负责引导修复。
 */
export function listSelectableModels(workspace: string): SelectableModel[] {
  let config: ResolvedConfig;
  try {
    config = loadConfig({ cwd: workspace, quiet: true });
  } catch {
    return [];
  }

  // key = `${providerId}::${upstreamModelId}`，同一 provider 指向同一上游模型的别名折叠。
  const byUpstream = new Map<string, SelectableModel>();
  const add = (
    providerId: string,
    alias: string,
    upstreamModelId: string,
    modelName: string | undefined,
  ) => {
    if (!alias || !upstreamModelId) return;
    const provider = config.providers[providerId];
    if (!provider) return;
    const dedupeKey = `${providerId}::${upstreamModelId}`;
    if (byUpstream.has(dedupeKey)) return;
    byUpstream.set(dedupeKey, {
      ref: `${providerId}/${alias}`,
      providerId,
      modelId: alias,
      upstreamModelId,
      providerName: provider.name,
      ...(modelName ? { modelName } : {}),
      hasCredential: !provider.missingCredential,
    });
  };

  for (const [providerId, provider] of Object.entries(config.providers)) {
    for (const [alias, model] of Object.entries(provider.models ?? {})) {
      add(providerId, alias, model.id ?? alias, model.name);
    }
  }

  // 保证当前默认模型一定在列表里。若它命中已有条目的别名或上游 id，就折叠进去；
  // 否则把它作为一个未声明模型追加（此时别名 == 上游 id）。
  if (config.model) {
    const slash = config.model.indexOf("/");
    if (slash > 0) {
      const providerId = config.model.slice(0, slash);
      const defaultModelId = config.model.slice(slash + 1);
      const provider = config.providers[providerId];
      const hit = provider
        ? Object.entries(provider.models ?? {}).find(
            ([alias, m]) => alias === defaultModelId || m.id === defaultModelId,
          )
        : undefined;
      if (hit) {
        const [alias, m] = hit;
        add(providerId, alias, m.id ?? alias, m.name);
      } else {
        add(providerId, defaultModelId, defaultModelId, undefined);
      }
    }
  }

  return [...byUpstream.values()];
}

/**
 * 校验一段 JSONC 文本是否为合法 warpcode 配置。
 *
 * VSCode 设置页"高级编辑"模式实时调用：返回空数组表示通过；非空时编辑器按 path 标红、
 * 禁用保存按钮。同时捕获 JSONC 语法错误（转成带行列号的 ConfigValidationError）。
 */
export function validateConfigText(text: string): ConfigValidationError[] {
  const parseErrors: ParseError[] = [];
  const parsed = parse(text, parseErrors, { allowTrailingComma: true, disallowComments: false });

  if (parseErrors.length > 0) {
    return parseErrors.map((e) => ({
      path: "",
      message: `JSONC syntax error at offset ${e.offset}: ${printParseErrorCode(e.error)}`,
    }));
  }

  const { errors } = validateConfig(parsed);
  return errors;
}

/**
 * 字段级更新一个 jsonc 配置，保留用户注释和格式。
 *
 * 用 jsonc-parser 的 `modify`/`applyEdits` 做 AST 级 patch，而不是 JSON.parse + stringify
 * 重写整个文件——后者会丢掉所有注释。写前先用 validateConfig 校验结果，不合法则抛错不写盘。
 *
 * @param workspace 工作区根（项目级时用）
 * @param scope "project"（默认）或 "global"
 * @param path 字段路径段，如 ["model"] 或 ["providers","openai","models"]
 * @param value 新值；传 `undefined` 删除该字段
 */
export function updateConfigField(
  workspace: string,
  scope: "project" | "global",
  path: string[],
  value: unknown,
): void {
  if (!Array.isArray(path) || path.length === 0) {
    throw new WarpcodeError("updateConfigField requires a non-empty field path.");
  }

  const file = scope === "global" ? globalConfigPath() : projectConfigPath(workspace);
  // 文件不存在时从空对象起步，modify 会创建整条路径。
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "{}";

  const edits = modify(existing, path, value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
  });
  const updated = applyEdits(existing, edits);

  // 写前校验：先确认 JSONC 可解析、schema 合法，避免把坏配置落盘。
  parseJsonc(updated, file);
  assertValidConfig(updated, file);

  // 文件可能尚不存在（首次写项目级配置），确保父目录存在。
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, updated, { encoding: "utf8" });
}

/** 内部辅助：解析+校验 jsonc 文本，非法时抛带 path 的 WarpcodeError。 */
function assertValidConfig(text: string, source: string): void {
  const errors = validateConfigText(text);
  if (errors.length > 0) {
    const details = errors
      .map((e) => `  - ${e.path ? `${e.path}: ` : ""}${e.message}`)
      .join("\n");
    throw new WarpcodeError(`Invalid warpcode.jsonc in ${source}:\n${details}`);
  }
}

/**
 * 读取一个 scope 的原始 jsonc 文本（VSCode 设置页"高级编辑"模式用）。
 * 文件不存在时返回空串。
 */
export function readConfigText(workspace: string, scope: "project" | "global"): string {
  const file = scope === "global" ? globalConfigPath() : projectConfigPath(workspace);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/**
 * 容忍错误地读取当前声明的 model 字符串。
 *
 * loadConfig 会因 model 指向未定义 provider、schema 错误等抛异常，届时 ResolvedConfig 拿不到，
 * 设置页 Simple 模式的输入框会变空——但坏值其实还在文件里，用户反而无法在原地看到并修改它。
 * 本函数直接对项目级/全局级 jsonc 原文做容错解析（忽略语法/校验错误）取出 model 字段，
 * 环境变量 WARPCODE_MODEL 优先级最高（与 loader 的标量覆盖一致）。仅用于"配置坏掉时回显"。
 */
export function readRawModel(workspace: string): string {
  const envModel = process.env.WARPCODE_MODEL?.trim();
  if (envModel) return envModel;
  for (const scope of ["project", "global"] as const) {
    const text = readConfigText(workspace, scope);
    if (!text) continue;
    // 容错解析：忽略 parse errors，只取 model 字段；文件语法坏掉时返回 undefined。
    const parsed = parse(text);
    if (parsed && typeof parsed === "object" && typeof (parsed as { model?: unknown }).model === "string") {
      const value = (parsed as { model: string }).model.trim();
      if (value) return value;
    }
  }
  return "";
}

/**
 * 整段写入一个 scope 的 jsonc 文本（高级编辑模式保存）。
 * 写前 parseJsonc + validateConfig，不合法抛 WarpcodeError 不写盘；返回写入的路径。
 */
export function writeConfigText(workspace: string, scope: "project" | "global", text: string): string {
  const file = scope === "global" ? globalConfigPath() : projectConfigPath(workspace);
  parseJsonc(text, file);
  assertValidConfig(text, file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { encoding: "utf8" });
  return file;
}

/**
 * 配置就绪检查：model 已设置且其解析到的主 provider 有凭证。
 * 供 VSCode 扩展首次启动判断是否显示引导卡片（bootstrap 自身也会做同样检查并抛错）。
 */
export function isModelConfigured(workspace: string): boolean {
  try {
    const config = loadConfig({ cwd: workspace, quiet: true });
    if (!config.model) return false;
    const providerId = config.model.split("/")[0];
    const provider = config.providers[providerId!];
    return Boolean(provider && !provider.missingCredential);
  } catch {
    return false;
  }
}

// 运行时类型 re-export，供入口层经 barrel 导入（不直接 import src/config/types）。
export type {
  ResolvedConfig,
  ResolvedProviderConfig,
  ResolvedModel,
  ProviderStatus,
  SelectableModel,
  ConfigValidationError,
  FeaturesConfig,
  RuntimeConfig,
  WebSearchConfig,
  LspConfig,
  LspServerConfig,
  ResolvedLspConfig,
  ResolvedLspServerConfig,
  ReferenceConfig,
  LocalReferenceConfig,
  GitReferenceConfig,
  ResolvedReference,
} from "../config/types.js";
export { BUILTIN_LSP_SERVER_IDS } from "../config/types.js";
