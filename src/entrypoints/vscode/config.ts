/**
 * VSCode 扩展配置管理。
 *
 * 以 `~/.warpcode/.env` 为唯一真相源，与 CLI 共享配置。
 *
 * 为什么不用 VSCode Settings + SecretStorage：
 *   - 会和 CLI 配置不一致，造成混乱
 *   - 设置页已经是独立 UI，不需要依赖原生设置面板
 *   - 单文件读写简单透明，用户可以直接编辑
 *
 * 读取时和 CLI 保持一致的优先级：
 *   1. process.env（真实 shell 环境变量，最高优先级）
 *   2. ~/.warpcode/.env（全局配置）
 *
 * 写入时只写 ~/.warpcode/.env，不动 shell 环境变量和项目级 .env。
 * 写入采用原地逐行更新，不认识的 key、注释、空行全部保留。
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { updateDotEnvFile, parseDotEnv } from "../../utils/env-writer.js";
import { readFileSync } from "node:fs";

export interface WarpcodeConfig {
  model: string;
  baseUrl: string;
  apiKey: string;
  provider: string;
}

/** .env 配置文件路径：~/.warpcode/.env */
export function getConfigPath(): string {
  return join(homedir(), ".warpcode", ".env");
}

/**
 * 读取当前配置。
 *
 * 优先级：process.env > ~/.warpcode/.env
 * （process.env 里已有值的话优先用它，和 CLI 行为一致）
 */
export function readConfig(): WarpcodeConfig {
  const envPath = getConfigPath();
  let fileConfig: Record<string, string> = {};
  try {
    const content = readFileSync(envPath, "utf8");
    fileConfig = parseDotEnv(content);
  } catch {
    // 文件不存在或读不到 → 当空处理
  }

  const model = process.env.WARPCODE_MODEL || fileConfig.WARPCODE_MODEL || "";
  const baseUrl = process.env.WARPCODE_BASE_URL || fileConfig.WARPCODE_BASE_URL || "";
  const apiKey = process.env.WARPCODE_API_KEY || fileConfig.WARPCODE_API_KEY || "";
  const provider =
    process.env.WARPCODE_PROVIDER ||
    fileConfig.WARPCODE_PROVIDER ||
    "openai-compatible";

  return { model, baseUrl, apiKey, provider };
}

/**
 * 把配置写入 ~/.warpcode/.env。
 *
 * 只写入传进来的字段（部分更新）；值为空字符串或 null 表示删除该 key。
 * 采用原地逐行更新，不认识的 key、注释、空行全部保留。
 */
export async function writeConfig(
  partial: Partial<Record<keyof WarpcodeConfig, string | null>>,
): Promise<void> {
  const envPath = getConfigPath();

  // 把 WarpcodeConfig 的 key 映射成 .env 里的 key
  const updates: Record<string, string | null> = {};
  if (partial.model !== undefined) updates.WARPCODE_MODEL = partial.model ?? null;
  if (partial.baseUrl !== undefined) updates.WARPCODE_BASE_URL = partial.baseUrl ?? null;
  if (partial.apiKey !== undefined) updates.WARPCODE_API_KEY = partial.apiKey ?? null;
  if (partial.provider !== undefined) updates.WARPCODE_PROVIDER = partial.provider ?? null;

  updateDotEnvFile(envPath, updates);
}

/**
 * 把配置同步到 process.env，供 runtime bootstrap 使用。
 * runtime 核心模块读的是 process.env 里的 WARPCODE_* 变量，
 * 所以启动前需要把 .env 里的值"灌"进去。
 *
 * 返回 true 表示核心配置（model / baseUrl / apiKey）都齐了。
 */
export async function ensureEnv(): Promise<boolean> {
  const { model, baseUrl, apiKey, provider } = readConfig();

  if (model && !process.env.WARPCODE_MODEL) process.env.WARPCODE_MODEL = model;
  if (baseUrl && !process.env.WARPCODE_BASE_URL) process.env.WARPCODE_BASE_URL = baseUrl;
  if (apiKey && !process.env.WARPCODE_API_KEY) process.env.WARPCODE_API_KEY = apiKey;
  if (provider && !process.env.WARPCODE_PROVIDER) process.env.WARPCODE_PROVIDER = provider;

  return Boolean(model && baseUrl && apiKey);
}

/**
 * 检查配置是否齐全（model / baseUrl / apiKey 都有值）。
 *
 * 保留这个函数是为了 runtime 启动前做快速检查——
 * webview 不再用它来决定显示什么界面。
 */
export function isConfigured(): boolean {
  const { model, baseUrl, apiKey } = readConfig();
  return Boolean(model && baseUrl && apiKey);
}
