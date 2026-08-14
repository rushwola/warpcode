import { WarpcodeError } from "../utils/errors.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { LlmProvider } from "./provider.js";
import type { ResolvedProviderConfig } from "../config/types.js";

/**
 * 从 loader 产出的 providers 记录构建 providerId → LlmProvider 注册表。
 *
 * 惰性失败（design v0.21 §7.3）：缺凭证的 provider 不实例化（missingCredential=true），
 * 它们仍出现在 ResolvedConfig.providers 里供设置页展示状态，但不会进入 registry。只有当
 * 某个 model 引用真正解析到缺凭证 provider 时，resolveModelRef 才抛可读错误。
 * 本地无 key provider（如 ollama，missingCredential=false 且 apiKey 缺省）正常实例化。
 */
export function buildProviderRegistry(
  providers: Record<string, ResolvedProviderConfig>,
): Map<string, LlmProvider> {
  const registry = new Map<string, LlmProvider>();
  for (const [id, resolved] of Object.entries(providers)) {
    if (resolved.missingCredential) continue;
    registry.set(id, createLlmProvider(resolved));
  }
  return registry;
}

/**
 * 根据已解析的 provider 配置创建 LLM provider adapter。
 *
 * v0.21：所有 provider 都走 OpenAI-compatible adapter（它已覆盖 OpenAI、OpenRouter、
 * DeepSeek、Groq、本地 Ollama/vLLM 等绝大多数服务）。未来新增原生 Anthropic adapter 时，
 * 在这里按 `resolved.api` 分派即可。
 *
 * 注意：modelContext（已知模型 context window）和 contextWindowOverride 在 adapter
 * 构造时注入，agent loop 仍按每次请求传 model 字符串。
 */
export function createLlmProvider(resolved: ResolvedProviderConfig): LlmProvider {
  switch (resolved.api) {
    case "openai-compatible":
      return new OpenAICompatibleProvider({
        // 本地无 key provider（ollama 等）没有真实 apiKey；OpenAI SDK 构造时拒绝空串，
        // 传一个占位符即可（请求不会带它通过鉴权，本地服务本就不校验）。
        apiKey: resolved.apiKey || "no-key",
        baseUrl: resolved.baseURL,
        modelContext: collectModelContext(resolved),
        contextWindowOverride: resolved.contextWindowOverride,
        headers: resolved.headers,
        body: resolved.body,
      });

    default:
      return assertNeverApi(resolved.api);
  }
}

/**
 * 从 ResolvedProviderConfig.models 提取 context window 映射。
 *
 * runAgent 把 **upstreamModelId**（真正发给 API 的模型 ID）同时传给
 * `streamChat({ model })` 和 `getContextWindowSize(model)`。而配置里 models map 的
 * key 是别名，`id` 才是上游 ID——因此这里同时按别名和上游 ID 登记 context，
 * 保证自定义 provider 用 `models: { chat: { id: "upstream-id" } }` 时两种查询都命中。
 */
function collectModelContext(resolved: ResolvedProviderConfig): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [alias, model] of Object.entries(resolved.models)) {
    if (typeof model.limit.context === "number") {
      result[alias] = model.limit.context;
      if (model.id && model.id !== alias) {
        result[model.id] = model.limit.context;
      }
    }
  }
  return result;
}

function assertNeverApi(api: never): never {
  throw new WarpcodeError(`Unsupported provider api type: ${String(api)}.`);
}
