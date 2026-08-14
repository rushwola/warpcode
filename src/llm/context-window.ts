/**
 * Context window 解析。
 *
 * v0.21 起，已知模型的 context window 不再维护一张"模型名 → 大小"的模糊匹配表，
 * 而是由 provider catalog + 用户在 warpcode.jsonc 里声明的 model.limit.context 提供
 * （见 src/config/catalog/）。模糊匹配会掩盖配置错误（拼错模型名却默默用了别的值），
 * catalog + 显式声明更可靠。
 *
 * 本模块只剩一个纯函数：按"全局覆盖 → 模型声明值 → 兜底"的优先级解析。
 */
import { FALLBACK_CONTEXT_WINDOW } from "../config/types.js";

/**
 * 解析单个模型实际使用的 context window。
 *
 * @param model 模型别名（传给上游 API 的 ID）
 * @param modelContext 该 provider 已知模型的 context window 映射（来自 catalog + 用户 patch）
 * @param globalOverride runtime.contextWindow，数字强制覆盖；null/undefined 表示不覆盖
 * @returns context window 大小（tokens）
 */
export function resolveContextWindow(
  model: string,
  modelContext: Record<string, number | undefined> | undefined,
  globalOverride: number | null | undefined,
): number {
  if (typeof globalOverride === "number" && globalOverride > 0) {
    return globalOverride;
  }

  const declared = modelContext?.[model];
  if (typeof declared === "number" && declared > 0) {
    return declared;
  }

  // 未声明模型：兜底 128K，并打印一次 info 提示用户可在配置里显式声明。
  console.warn(
    `[config] model "${model}" has no declared context window, falling back to ${FALLBACK_CONTEXT_WINDOW}.` +
    ` Set "providers.<id>.models.${model}.limit.context" in warpcode.jsonc to silence this.`,
  );
  return FALLBACK_CONTEXT_WINDOW;
}

/**
 * @deprecated v0.21 起使用 {@link resolveContextWindow}。保留该导出仅为过渡，
 * 内部不再有模糊匹配表。
 */
export function getContextWindowSize(
  model: string,
  envOverride?: number,
): number {
  return resolveContextWindow(model, undefined, envOverride ?? null);
}
