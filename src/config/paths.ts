/**
 * 配置文件路径约定。
 *
 * 集中管理全局/项目两级配置文件的路径，避免 loader、auth store、facade 各自拼路径。
 */
import { homedir } from "node:os";
import { join } from "node:path";

/** 全局配置目录 ~/.warpcode。 */
export function globalConfigDir(): string {
  return join(homedir(), ".warpcode");
}

/** 全局用户级 warpcode.jsonc 路径（个人偏好、个人 provider，不进 git）。 */
export function globalConfigPath(): string {
  return join(globalConfigDir(), "warpcode.jsonc");
}

/** 项目级 warpcode.jsonc 路径（团队共享，进 git，无密钥）。 */
export function projectConfigPath(workspaceRoot: string): string {
  return join(workspaceRoot, ".warpcode", "warpcode.jsonc");
}

/** 密钥存储路径（固定全局一份，0600）。 */
export function authFilePath(): string {
  return join(globalConfigDir(), "auth.json");
}
