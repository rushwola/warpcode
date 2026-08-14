import { readFile } from "node:fs/promises";
import path from "node:path";

import { WarpcodeError } from "../utils/errors.js";
import { HOOK_EVENTS } from "./types.js";
import type {
  CommandHookConfig,
  HookEvent,
  HookMatcher,
  HooksConfig,
} from "./types.js";

// Hook 配置固定放在工作区内部，不读取用户主目录或工作区外的同名文件。
const HOOKS_CONFIG_PATH = path.join(".warpcode", "hooks.json");
// 单个 Hook 最长执行一分钟；配置加载阶段就限制上界，避免异常值进入执行器。
const MAX_HOOK_TIMEOUT_MS = 60_000;

// 每一层分别维护字段白名单。相比忽略未知字段，严格拒绝更容易暴露拼写错误，
// 也能防止用户误以为某项安全相关配置已经生效。
const ROOT_FIELDS = new Set(["hooks"]);
const MATCHER_FIELDS = new Set(["match", "hooks"]);
const COMMAND_FIELDS = new Set(["type", "command", "timeout"]);

/**
 * 加载项目级 Hook 配置。
 *
 * 文件不存在是正常情况；文件一旦存在就严格校验，避免用户以为安全校验已经启用，
 * 实际却因为拼写或结构错误被静默跳过。
 *
 * v0.21：开关由 bootstrap 据 config.features.hooks 以 `enabled` 传入，本模块不再
 * 直读 process.env.WARPCODE_DISABLE_HOOKS。enabled=false（含缺省被调用方显式传入）
 * 时直接返回空配置，确保禁用 Hooks 时损坏的配置也不会阻止启动。
 */
export async function loadHooksConfig(
  workspaceRoot: string,
  options: { enabled?: boolean } = {},
): Promise<HooksConfig> {
  if (options.enabled === false) {
    return { hooks: {} };
  }

  const configPath = path.join(workspaceRoot, HOOKS_CONFIG_PATH);
  // ENOENT 表示项目没有配置 Hooks，是受支持的空配置；其他读取错误必须向上抛出，
  // 否则权限、编码或文件系统故障会被误报成“没有配置”。
  const raw = await readFile(configPath, "utf8").catch((error: unknown) => {
    if (isNotFoundError(error)) return undefined;
    throw error;
  });

  if (raw === undefined) return { hooks: {} };

  // JSON.parse 的结果从外部进入，先保持为 unknown，后续通过逐层校验收窄类型。
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw invalidConfig(configPath, message);
  }

  return readHooksConfig(parsed, configPath);
}

function readHooksConfig(value: unknown, configPath: string): HooksConfig {
  // 解析器只接受 plain JSON object；数组和 null 虽然 typeof 也是 object，
  // 但都不具备配置根节点的键值语义。
  if (!isRecord(value)) {
    throw invalidConfig(configPath, "expected a JSON object");
  }
  assertKnownFields(value, ROOT_FIELDS, configPath, "root");

  // 允许省略 hooks，便于保留一个空配置文件；一旦提供则必须完整符合 schema。
  if (value.hooks === undefined) return { hooks: {} };
  if (!isRecord(value.hooks)) {
    throw invalidConfig(configPath, '"hooks" must be an object');
  }

  // Partial 表示用户可以只配置八种事件中的一部分；事件名通过 isHookEvent
  // 校验后才能安全地作为强类型 Record 的键使用。
  const hooks: Partial<Record<HookEvent, HookMatcher[]>> = {};
  for (const [rawEvent, rawMatchers] of Object.entries(value.hooks)) {
    if (!isHookEvent(rawEvent)) {
      throw invalidConfig(configPath, `unknown hook event "${rawEvent}"`);
    }
    if (!Array.isArray(rawMatchers)) {
      throw invalidConfig(configPath, `hooks.${rawEvent} must be an array`);
    }
    hooks[rawEvent] = rawMatchers.map((matcher, index) =>
      readMatcher(matcher, configPath, rawEvent, index),
    );
  }

  return { hooks };
}

function readMatcher(
  value: unknown,
  configPath: string,
  event: HookEvent,
  index: number,
): HookMatcher {
  const field = `hooks.${event}[${index}]`;
  if (!isRecord(value)) {
    throw invalidConfig(configPath, `${field} must be an object`);
  }
  assertKnownFields(value, MATCHER_FIELDS, configPath, field);

  // matcher 自身是筛选条件，内部 hooks 是命中后按声明顺序执行的命令列表。
  const match = value.match;
  if (match !== undefined) {
    if (typeof match !== "string") {
      throw invalidConfig(configPath, `${field}.match must be a string`);
    }
    validateMatcher(match, configPath, `${field}.match`);
  }

  // 空命令列表没有可观察行为，通常意味着配置遗漏，因此直接视为错误。
  if (!Array.isArray(value.hooks) || value.hooks.length === 0) {
    throw invalidConfig(configPath, `${field}.hooks must be a non-empty array`);
  }

  return {
    ...(match !== undefined ? { match } : {}),
    hooks: value.hooks.map((hook, hookIndex) =>
      readCommandHook(hook, configPath, `${field}.hooks[${hookIndex}]`),
    ),
  };
}

function readCommandHook(
  value: unknown,
  configPath: string,
  field: string,
): CommandHookConfig {
  if (!isRecord(value)) {
    throw invalidConfig(configPath, `${field} must be an object`);
  }
  assertKnownFields(value, COMMAND_FIELDS, configPath, field);

  // v0.14 只实现 command Hook。显式校验判别字段，给未来增加其他 Hook 类型
  // 留出清晰的联合类型扩展点，同时拒绝当前版本无法执行的配置。
  if (value.type !== "command") {
    throw invalidConfig(configPath, `${field}.type must be "command"`);
  }
  if (typeof value.command !== "string" || value.command.trim() === "") {
    throw invalidConfig(configPath, `${field}.command must be a non-empty string`);
  }

  // timeout 使用毫秒且必须为整数。这里不填默认值，交由执行层统一决定默认超时，
  // 从而保留“用户未配置”和“用户显式配置”之间的区别。
  if (
    value.timeout !== undefined &&
    (typeof value.timeout !== "number" ||
      !Number.isInteger(value.timeout) ||
      value.timeout < 1 ||
      value.timeout > MAX_HOOK_TIMEOUT_MS)
  ) {
    throw invalidConfig(
      configPath,
      `${field}.timeout must be an integer between 1 and ${MAX_HOOK_TIMEOUT_MS}`,
    );
  }

  return {
    type: "command",
    command: value.command,
    ...(value.timeout !== undefined ? { timeout: value.timeout } : {}),
  };
}

/**
 * v0.14 的 matcher 只支持三种简单形态：空值、pipe 分隔精确名、锚定正则。
 * 含有正则元字符但没有 ^/$ 锚点时拒绝，避免配置看起来像正则却按精确字符串处理。
 */
function validateMatcher(match: string, configPath: string, field: string): void {
  if (match === "") return;

  if (match.includes("|")) {
    const parts = match.split("|").map((part) => part.trim());
    if (parts.some((part) => part === "")) {
      throw invalidConfig(configPath, `${field} contains an empty pipe segment`);
    }
    return;
  }

  const looksLikeRegex = match.startsWith("^") || match.endsWith("$");
  if (looksLikeRegex) {
    if (!match.startsWith("^") || !match.endsWith("$")) {
      throw invalidConfig(configPath, `${field} regex must be anchored with both ^ and $`);
    }
    try {
      new RegExp(match);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw invalidConfig(configPath, `${field} is not a valid regular expression: ${message}`);
    }
    return;
  }

  if (/[.*+?()[\]{}\\]/u.test(match)) {
    throw invalidConfig(configPath, `${field} regex-like patterns must be anchored with ^ and $`);
  }
}

function assertKnownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  configPath: string,
  field: string,
): void {
  // 未知字段不做向前兼容：Hook 会参与权限和工具执行流程，静默忽略拼写错误
  // 比启动时明确失败更危险。
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw invalidConfig(configPath, `${field} contains unknown field "${key}"`);
    }
  }
}

function isHookEvent(value: string): value is HookEvent {
  // HOOK_EVENTS 同时作为运行时真值来源和 HookEvent 类型来源，避免两份事件清单漂移。
  return (HOOK_EVENTS as readonly string[]).includes(value);
}

function invalidConfig(configPath: string, message: string): WarpcodeError {
  // 集中统一错误前缀，让 CLI 能直接指出具体配置文件和失败字段。
  return new WarpcodeError(`Invalid hooks config at ${configPath}: ${message}.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFoundError(error: unknown): boolean {
  // 不依赖 NodeJS.ErrnoException 的强制断言；先按运行时形状收窄，兼容 unknown catch。
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}
