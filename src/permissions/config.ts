import { readFile } from "node:fs/promises";
import path from "node:path";

import { WarpcodeError } from "../utils/errors.js";
import type { Workspace } from "../workspace/types.js";
import { DEFAULT_PERMISSION_POLICY } from "./default-policy.js";
import type {
  PermissionBehavior,
  PermissionConfig,
  PermissionMode,
  PermissionModeConfig,
  PermissionPolicy,
  PermissionRule,
  ResolvedPermissionRule,
} from "./types.js";

const CONFIG_PATH = ".warpcode/config.json";

const ALL_MODES: PermissionMode[] = [
  "default",
  "dontAsk",
  "acceptEdits",
  "bypassPermissions",
  "plan",
];

/**
 * 从"已解析的 JSON 值"严格解析 permissions 段。
 *
 * v0.21 起这是一个纯函数：不读文件、不读 process.env，只负责把 unknown 形状的值
 * 收窄成 PermissionConfig。warpcode.jsonc 的 schema 校验（src/config/schema.ts）和
 * 旧 config.json 读取都复用它，保证两处 permissions 校验逻辑只有一份。
 *
 * @param value 解析后的 JSON 值
 * @param fieldPrefix 错误信息前缀，形如 "permissions" 或 "permissions.modes"
 */
export function parsePermissionConfig(value: unknown, fieldPrefix = "permissions"): PermissionConfig {
  if (!isRecord(value)) {
    throw new WarpcodeError(`Invalid ${fieldPrefix}: expected an object.`);
  }

  assertKnownFields(value, ["defaultMode", "modes"], fieldPrefix);

  const defaultMode = readMode(value.defaultMode, `${fieldPrefix}.defaultMode`);
  const modes = readModes(value.modes, `${fieldPrefix}.modes`);

  return { defaultMode, modes };
}

/**
 * 把已解析的 PermissionConfig 落成运行时 PermissionPolicy：选定当前 mode、
 * 取出该 mode 的规则并追加内置默认规则。
 *
 * @param config 可能为 undefined（未配置 permissions 段）
 */
export function resolvePermissionPolicy(config: PermissionConfig | undefined): PermissionPolicy {
  if (!config) {
    return cloneDefaultPolicy();
  }

  const mode = config.defaultMode ?? DEFAULT_PERMISSION_POLICY.mode;
  const configuredRules = config.modes?.[mode]?.rules ?? [];
  const resolvedConfigRules = resolveConfigRules(configuredRules, mode);

  return {
    mode,
    // 当前 mode 的用户规则排在默认规则前面：PermissionGate 用 find 找第一条命中，
    // 这个顺序表示"当前 mode 配置优先，其余回落到默认规则"。
    rules: [...resolvedConfigRules, ...DEFAULT_PERMISSION_POLICY.rules],
  };
}

/**
 * 读取项目级权限配置，并生成当前运行时实际使用的 PermissionPolicy。
 *
 * v0.21 起 warpcode.jsonc 是 permissions 的唯一来源；本函数保留对旧
 * `.warpcode/config.json` 的读取仅作过渡，bootstrap 已不再调用它。
 */
export async function loadPermissionPolicy(workspace: Workspace): Promise<PermissionPolicy> {
  const configPath = path.join(workspace.root, CONFIG_PATH);

  const rawConfig = await readFile(configPath, "utf8").catch((error: unknown) => {
    if (isNotFoundError(error)) {
      return undefined;
    }
    throw error;
  });

  if (rawConfig === undefined) {
    return cloneDefaultPolicy();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawConfig) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WarpcodeError(`Invalid ${CONFIG_PATH}: ${message}`);
  }

  if (!isRecord(parsed)) {
    throw new WarpcodeError(`Invalid ${CONFIG_PATH}: expected a JSON object.`);
  }

  const permissions = parsed.permissions === undefined ? undefined : parsePermissionConfig(parsed.permissions);
  return resolvePermissionPolicy(permissions);
}

function resolveConfigRules(rules: PermissionRule[], mode: PermissionMode): ResolvedPermissionRule[] {
  return rules.map((rule) => ({
    ...rule,
    source: "config",
    sourceMode: mode,
  }));
}

function readModes(value: unknown, fieldName: string): PermissionConfig["modes"] {
  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new WarpcodeError(`Invalid ${fieldName}: expected an object.`);
  }

  const modes: PermissionConfig["modes"] = {};

  for (const [modeName, modeConfig] of Object.entries(value)) {
    const mode = readMode(modeName, fieldName);
    if (mode) {
      modes[mode] = readModeConfig(modeConfig, mode, `${fieldName}.${modeName}`);
    }
  }

  return modes;
}

function readModeConfig(value: unknown, mode: PermissionMode, fieldName: string): PermissionModeConfig {
  if (!isRecord(value)) {
    throw new WarpcodeError(`Invalid ${fieldName}: expected an object.`);
  }

  assertKnownFields(value, ["rules"], fieldName);

  return {
    rules: readRules(value.rules, `${fieldName}.rules`),
  };
}

function readMode(value: unknown, fieldName: string): PermissionMode | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value === "string" && (ALL_MODES as string[]).includes(value)) {
    return value as PermissionMode;
  }

  throw new WarpcodeError(
    `Invalid ${fieldName}: ${String(value)}. Expected one of ${ALL_MODES.join(", ")}.`,
  );
}

function readRules(value: unknown, fieldName: string): PermissionRule[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Array.isArray(value)) {
    throw new WarpcodeError(`Invalid ${fieldName}: expected an array.`);
  }

  return value.map((rule, index) => readRule(rule, `${fieldName}[${index}]`));
}

function readRule(value: unknown, fieldName: string): PermissionRule {
  if (!isRecord(value)) {
    throw new WarpcodeError(`Invalid ${fieldName}: expected an object.`);
  }

  assertKnownFields(value, ["tool", "behavior", "pattern"], fieldName);

  if (typeof value.tool !== "string" || value.tool.trim() === "") {
    throw new WarpcodeError(`Invalid ${fieldName}.tool: expected a non-empty string.`);
  }

  const behavior = readBehavior(value.behavior, `${fieldName}.behavior`);
  const pattern = value.pattern;

  if (pattern !== undefined && typeof pattern !== "string") {
    throw new WarpcodeError(`Invalid ${fieldName}.pattern: expected a string.`);
  }

  return {
    tool: value.tool,
    behavior,
    ...(pattern !== undefined ? { pattern } : {}),
  };
}

function readBehavior(value: unknown, fieldName: string): PermissionBehavior {
  if (value === "allow" || value === "confirm" || value === "deny") {
    return value;
  }

  throw new WarpcodeError(
    `Invalid ${fieldName}: ${String(value)}. Expected one of allow, confirm, deny.`,
  );
}

/** 严格拒绝未知字段：安全相关配置静默忽略拼写错误比启动失败更危险。 */
function assertKnownFields(value: Record<string, unknown>, allowed: string[], fieldPrefix: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new WarpcodeError(
        `Unknown field "${key}" at ${fieldPrefix}${allowed.length ? ` (allowed: ${allowed.join(", ")})` : ""}.`,
      );
    }
  }
}

function cloneDefaultPolicy(): PermissionPolicy {
  return {
    mode: DEFAULT_PERMISSION_POLICY.mode,
    rules: [...DEFAULT_PERMISSION_POLICY.rules],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}
