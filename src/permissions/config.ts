import { readFile } from "node:fs/promises";
import path from "node:path";

import { AgentLoomError } from "../utils/errors.js";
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

const CONFIG_PATH = ".agentloom/config.json";

/**
 * 读取项目级权限配置，并生成当前运行时实际使用的 PermissionPolicy。
 *
 * 配置文件可以为不同 PermissionMode 分别配置规则；当前运行时选择哪个 mode，就只取该
 * mode 下的规则，再追加内置默认规则。v0.5 暂时没有 CLI/session 覆盖 mode 的入口，
 * 所以 active mode 来自 config.permissions.defaultMode 或内置 default。
 */
export async function loadPermissionPolicy(workspace: Workspace): Promise<PermissionPolicy> {
  /**
   * 权限配置是项目级配置，因此固定从 workspace root 下读取。
   *
   * 不直接使用 process.cwd()，是为了让测试、worktree、subagent 等场景可以通过不同 Workspace
   * 获得隔离的权限配置。
   */
  const configPath = path.join(workspace.root, CONFIG_PATH);

  /**
   * 尝试读取 .agentloom/config.json。
   *
   * 配置文件不存在是正常情况：AgentLoom 应该使用安全默认策略并保持开箱即用。其他读取错误
   * 例如权限不足、路径异常等不能吞掉，否则用户会误以为配置正常加载。
   */
  const rawConfig = await readFile(configPath, "utf8").catch((error: unknown) => {
    if (isNotFoundError(error)) {
      return undefined;
    }

    throw error;
  });

  /** 没有配置文件时，直接返回内置默认策略。 */
  if (rawConfig === undefined) {
    return cloneDefaultPolicy();
  }

  /**
   * 配置文件存在时必须严格解析。
   *
   * JSON 格式错误或字段非法都应该报错，而不是静默回退默认策略，避免安全配置“看起来写了，
   * 实际没生效”。
   */
  const parsed = parseConfigJson(rawConfig);
  const permissions = readPermissionConfig(parsed);

  /** 配置文件可以暂时不写 permissions 字段；这种情况下等价于未配置权限策略。 */
  if (!permissions) {
    return cloneDefaultPolicy();
  }

  /**
   * 当前运行时使用的 mode。
   *
   * v0.5 暂时只支持从 config 的 defaultMode 获取；如果用户没有配置 defaultMode，则回落到
   * DEFAULT_PERMISSION_POLICY.mode。未来可以在这里接入 CLI 参数或 session 命令作为更高优先级覆盖。
   */
  const mode = permissions.defaultMode ?? DEFAULT_PERMISSION_POLICY.mode;

  /**
   * 只读取当前 mode 对应的用户规则。
   *
   * 例如 mode 是 acceptEdits 时，只加载 permissions.modes.acceptEdits.rules，不会把 default、dontAsk
   * 等其他模式的规则混在一起。
   */
  const configuredRules = permissions.modes?.[mode]?.rules ?? [];
  const resolvedConfigRules = resolveConfigRules(configuredRules, mode);

  return {
    mode,
    /**
     * 仅加载当前 mode 下的用户规则，并把它们放在默认规则前面。
     *
     * PermissionGate 当前用 find 找第一条命中规则，因此这个顺序表示“当前 mode 的配置优先，
     * 其余未配置工具回落到默认规则”。ResolvedPermissionRule 会保留 source/sourceMode，
     * 避免 PermissionMode 后续错误覆盖用户在当前 mode 下显式配置的规则。
     */
    rules: [...resolvedConfigRules, ...DEFAULT_PERMISSION_POLICY.rules],
  };
}

function resolveConfigRules(rules: PermissionRule[], mode: PermissionMode): ResolvedPermissionRule[] {
  return rules.map((rule) => ({
    ...rule,
    source: "config",
    sourceMode: mode,
  }));
}

function parseConfigJson(rawConfig: string): unknown {
  try {
    return JSON.parse(rawConfig) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AgentLoomError(`Invalid .agentloom/config.json: ${message}`);
  }
}

function readPermissionConfig(config: unknown): PermissionConfig | undefined {
  /**
   * 顶层配置必须是 JSON object。
   *
   * 例如 `{ "permissions": { ... } }`。如果顶层是数组、字符串或 null，说明配置文件形态错误。
   */
  if (!isRecord(config)) {
    throw new AgentLoomError("Invalid .agentloom/config.json: expected a JSON object.");
  }

  /**
   * permissions 字段是可选的。
   *
   * 这样 `.agentloom/config.json` 后续可以同时承载其他配置；如果没有 permissions，就表示权限
   * 系统未配置，调用方会回退到默认权限策略。
   */
  const permissions = config.permissions;

  if (permissions === undefined) {
    return undefined;
  }

  /** permissions 一旦出现，就必须是 object，避免用户写了配置但结构不生效。 */
  if (!isRecord(permissions)) {
    throw new AgentLoomError("Invalid permissions config: expected permissions to be an object.");
  }

  return {
    /** 项目默认 mode；未来可被 CLI 参数或 session 命令覆盖。 */
    defaultMode: readMode(permissions.defaultMode, "permissions.defaultMode"),
    /** 按 PermissionMode 分组的规则配置。 */
    modes: readModes(permissions.modes),
  };
}

function readModes(value: unknown): PermissionConfig["modes"] {
  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new AgentLoomError("Invalid permissions.modes: expected an object.");
  }

  const modes: PermissionConfig["modes"] = {};

  for (const [modeName, modeConfig] of Object.entries(value)) {
    const mode = readMode(modeName, `permissions.modes.${modeName}`);

    if (!mode) {
      continue;
    }

    modes[mode] = readModeConfig(modeConfig, mode);
  }

  return modes;
}

function readModeConfig(value: unknown, mode: PermissionMode): PermissionModeConfig {
  if (!isRecord(value)) {
    throw new AgentLoomError(`Invalid permissions.modes.${mode}: expected an object.`);
  }

  return {
    rules: readRules(value.rules, `permissions.modes.${mode}.rules`),
  };
}

function readMode(value: unknown, fieldName: string): PermissionMode | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value === "default" || value === "dontAsk" || value === "acceptEdits" || value === "bypassPermissions") {
    return value;
  }

  throw new AgentLoomError(`Invalid ${fieldName}: ${String(value)}.`);
}

function readRules(value: unknown, fieldName: string): PermissionRule[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Array.isArray(value)) {
    throw new AgentLoomError(`Invalid ${fieldName}: expected an array.`);
  }

  return value.map((rule, index) => readRule(rule, `${fieldName}[${index}]`));
}

function readRule(value: unknown, fieldName: string): PermissionRule {
  if (!isRecord(value)) {
    throw new AgentLoomError(`Invalid ${fieldName}: expected an object.`);
  }

  if (typeof value.tool !== "string" || value.tool.trim() === "") {
    throw new AgentLoomError(`Invalid ${fieldName}.tool: expected a non-empty string.`);
  }

  const behavior = readBehavior(value.behavior, fieldName);
  const pattern = value.pattern;

  if (pattern !== undefined && typeof pattern !== "string") {
    throw new AgentLoomError(`Invalid ${fieldName}.pattern: expected a string.`);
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

  throw new AgentLoomError(`Invalid ${fieldName}.behavior: ${String(value)}.`);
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
