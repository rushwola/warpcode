/**
 * 密钥查找链。
 *
 * 解析某个 provider 的密钥时按顺序查找，第一个命中即返回（design v0.21 §6.2）：
 *   1. 环境变量：provider 声明的 env 数组（未声明则用 catalog 约定），随后统一兜底
 *      WARPCODE_API_KEY_<UPPERCASED_PROVIDER_ID>；
 *   2. auth.json 的 credentials[providerId]；
 *   3. 都没有 → 标记 missingCredential。
 *
 * 本地无 key provider（如 ollama，env 为空数组）不需要凭证：直接返回 no-key 状态，
 * 不算 missing。旧的无来源 WARPCODE_API_KEY（不带 provider id）v0.21 起不再读取。
 */
import { getApiKey } from "./store.js";

export type ResolvedCredential = {
  /** 解析到的 api key 明文；无 key provider 或缺失时为 undefined。 */
  apiKey?: string;
  /** true 表示该 provider 需要 key 但没找到（惰性失败标记）。 */
  missingCredential: boolean;
};

/**
 * @param providerId  provider id（小写）
 * @param envVarNames 该 provider 按优先级查找的环境变量名列表（catalog 或用户声明）
 * @param keyless     true 表示该 provider 本来就不需要 key（如本地 ollama）；
 *                    直接返回无凭证状态，不查环境变量/auth。
 * @param authPath    auth.json 路径（测试可注入）
 */
export function resolveCredential(
  providerId: string,
  envVarNames: readonly string[],
  keyless: boolean,
  authPath?: string,
): ResolvedCredential {
  // 本地无 key 服务（如 ollama）：catalog 显式 env=[] 且用户未追加 env。
  if (keyless) {
    return { missingCredential: false };
  }

  // 1. 环境变量：先按 provider 声明/约定的变量名，再统一兜底 WARPCODE_API_KEY_<ID>。
  const fallbackVar = `WARPCODE_API_KEY_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const names = [...envVarNames, fallbackVar];
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) {
      return { apiKey: value, missingCredential: false };
    }
  }

  // 2. auth.json（VSCode 设置页 / `warpcode config set-key` 写入的主路径）。
  const fromAuth = getApiKey(providerId, authPath);
  if (fromAuth) {
    return { apiKey: fromAuth, missingCredential: false };
  }

  // 3. 缺失：不立即抛错（惰性失败，见 loader），只做标记。
  return { missingCredential: true };
}
