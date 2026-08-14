/**
 * VSCode 扩展配置桥（v0.21）。
 *
 * v0.21 起配置真相源是：
 *   - 结构化主配置：<workspace>/.warpcode/warpcode.jsonc（项目级，可提交）
 *   - 密钥：~/.warpcode/auth.json（0600，独立）
 *   - ~/.warpcode/warpcode.jsonc（全局兜底）
 * 旧的 ~/.warpcode/.env 降级为"密钥兜底 + 环境覆盖通道"，不再是设置页的写入目标。
 *
 * 所有读写都经 src/runtime/config.ts facade——本文件作为入口层不能直接 import src/config/
 * （由 check:boundaries 强制）。这里只做 VSCode 侧需要的轻量封装和路径暴露。
 */
import {
  getEffectiveConfig,
  globalConfigPath,
  initConfigTemplate,
  isModelConfigured,
  listProviders,
  projectConfigPath,
  readConfigText,
  setCredential,
  unsetCredential,
  updateConfigField,
  validateConfigText,
  writeConfigText,
  type ProviderStatus,
  type ResolvedConfig,
} from "../../runtime/index.js";

export type { ProviderStatus, ResolvedConfig };

/** 项目级 warpcode.jsonc 路径。 */
export function getProjectConfigPath(workspace: string): string {
  return projectConfigPath(workspace);
}

/** 全局级 warpcode.jsonc 路径。 */
export function getGlobalConfigPath(): string {
  return globalConfigPath();
}

/** 读取当前生效的只读配置（catalog→全局→项目→env 合并后）。 */
export function readEffectiveConfig(workspace: string): ResolvedConfig {
  return getEffectiveConfig(workspace);
}

/** 列出所有 provider 及凭证状态。 */
export function readProviders(workspace: string): ProviderStatus[] {
  return listProviders(workspace);
}

/** 配置是否就绪（model 已设且主 provider 有凭证）。 */
export function isConfigured(workspace: string): boolean {
  return isModelConfigured(workspace);
}

/** 生成最小配置模板（已存在拒绝覆盖，除非 force）。 */
export function initializeConfig(
  workspace: string,
  options: { global?: boolean; force?: boolean } = {},
): string {
  return initConfigTemplate(workspace, options);
}

/** 写入/更新一个凭证到 auth.json（0600）。 */
export function saveCredential(id: string, key: string): void {
  setCredential(id, key);
}

/** 删除一个凭证。 */
export function removeCredential(id: string): void {
  unsetCredential(id);
}

/** 读取某个 scope 的原始 jsonc 文本（高级编辑器用）。 */
export function readRawConfig(workspace: string, scope: "project" | "global"): string {
  return readConfigText(workspace, scope);
}

/** 整段写回 jsonc 文本（写前校验，不合法不写盘）。 */
export function writeRawConfig(
  workspace: string,
  scope: "project" | "global",
  text: string,
): string {
  return writeConfigText(workspace, scope, text);
}

/** 字段级更新 jsonc（保留注释）。path 如 ["model"]。 */
export function patchConfigField(
  workspace: string,
  scope: "project" | "global",
  path: string[],
  value: unknown,
): void {
  updateConfigField(workspace, scope, path, value);
}

/** 校验一段 jsonc 文本，返回错误列表（空数组=通过）。 */
export function validateConfig(text: string) {
  return validateConfigText(text);
}
