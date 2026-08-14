/**
 * "provider/model" 引用解析。
 *
 * 引用按第一个 `/` 分割；modelId 自身含 `/` 是合法的（如 openrouter 的
 * "openrouter/openai/gpt-5" → providerId=openrouter, modelId="openai/gpt-5"）。
 */
import { WarpcodeError } from "../utils/errors.js";
import type { LlmProvider } from "../llm/provider.js";
import { resolveContextWindow } from "../llm/context-window.js";
import type { ModelRef, ResolvedConfig, ResolvedModel } from "./types.js";

/** 把 "provider/model" 字符串切成 { providerId, modelId }；缺 `/` 抛错。 */
export function parseModelRef(ref: string, where = "model"): ModelRef {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) {
    throw new WarpcodeError(
      `Invalid ${where} reference "${ref}": expected "provider/model" form.`,
    );
  }
  return { providerId: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

/**
 * 把一个模型引用解析成可直接用于 agent loop 的 ResolvedModel。
 *
 * @param ref       "provider/model"
 * @param config    合并后的 ResolvedConfig（用于查 provider 配置与 runtime 覆盖）
 * @param registry  providerId → 已实例化的 LlmProvider
 * @param where     错误信息中的字段定位（model / agents.subagent.model）
 */
export function resolveModelRef(
  ref: string,
  config: ResolvedConfig,
  registry: Map<string, LlmProvider>,
  where = "model",
): ResolvedModel {
  const { providerId, modelId } = parseModelRef(ref, where);

  const providerConfig = config.providers[providerId];
  if (!providerConfig) {
    throw new WarpcodeError(
      `${where} references unknown provider "${providerId}".`,
      { hint: `Declare it under "providers" in warpcode.jsonc, or fix the reference.` },
    );
  }

  if (providerConfig.missingCredential) {
    throw new WarpcodeError(
      `No credential for provider "${providerId}".`,
      {
        hint: `Set it via \`warpcode config set-key ${providerId}\`, the VSCode settings page, or the WARPCODE_API_KEY_${providerId.toUpperCase()} environment variable.`,
      },
    );
  }

  const provider = registry.get(providerId);
  if (!provider) {
    // 有凭证但 registry 没有实例：编程错误（loader 应已实例化）。
    throw new WarpcodeError(`Provider "${providerId}" was not instantiated.`);
  }

  // 既允许用别名（models map 的 key）引用，也允许裸写上游 id（ModelConfig.id）引用——
  // 后者常见于用户直接把服务商文档里的模型名贴进 "model" 字段。命中别名或 id 都算声明的
  // 模型，从而让其 limit 等配置生效；都没命中则当作未声明的直通模型。
  const models = providerConfig.models ?? {};
  const modelEntry =
    models[modelId] ??
    Object.values(models).find((m) => m.id === modelId);
  const upstreamModelId = modelEntry?.id ?? modelId;

  // context window：全局覆盖 → 模型声明值 → 兜底。按别名建表，命中的声明条目据此取 limit。
  const modelContext: Record<string, number | undefined> = {};
  for (const [alias, m] of Object.entries(models)) {
    modelContext[alias] = m.limit?.context;
  }
  // 用命中条目的别名查表（裸写上游 id 时 modelId 本身不在表里）。
  const matchedAlias =
    modelEntry && models[modelId] === modelEntry
      ? modelId
      : Object.keys(models).find((alias) => models[alias] === modelEntry);
  const contextWindow = resolveContextWindow(
    matchedAlias ?? modelId,
    modelContext,
    config.runtime.contextWindow,
  );

  // 输出上限：取声明条目的 limit.output（正数）；未声明/非法值时 undefined，
  // 表示不强制——上下文裁剪用默认预留，请求不传 max_tokens。
  const rawOutput = modelEntry?.limit?.output;
  const maxOutputTokens =
    typeof rawOutput === "number" && rawOutput > 0 ? rawOutput : undefined;

  return { provider, providerId, modelId, upstreamModelId, contextWindow, maxOutputTokens };
}
