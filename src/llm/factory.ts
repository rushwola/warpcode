import { AgentLoomError } from "../utils/errors.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { LlmProvider, LlmProviderId } from "./provider.js";

/**
 * 创建 LLM provider 所需的最小配置。
 *
 * 这里刻意只接收 provider adapter 构造需要的字段，不接收 model。model 仍然属于
 * 每次模型请求的参数，由 CLI / REPL / agent loop 继续按现有链路传递，避免 factory
 * 在 v0.3.1 阶段承担过多职责。
 */
export type LlmProviderFactoryConfig = {
  provider: LlmProviderId;
  apiKey: string;
  baseUrl: string;
  contextWindow?: number;
};

/**
 * 根据配置创建 AgentLoom 内部统一的 LLM provider。
 *
 * 这是 v0.3.1 的轻量 factory：它只把 provider 创建入口从 CLI 收敛到 LLM 层，
 * 不实现完整多 provider 架构。provider registry、dynamic import、多 SDK 和
 * provider-specific config 都留给后续真正引入第二个 provider 时再做。
 */
export function createLlmProvider(config: LlmProviderFactoryConfig): LlmProvider {
  switch (config.provider) {
    case "openai-compatible":
      return new OpenAICompatibleProvider({
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        contextWindow: config.contextWindow,
      });

    case "custom":
      throw new AgentLoomError("AGENT_LOOM_PROVIDER=custom is not implemented yet.");

    default:
      return assertNeverProvider(config.provider);
  }
}

/**
 * provider 类型的穷尽性检查。
 *
 * 如果后续给 LlmProviderId 增加新取值但忘记更新 createLlmProvider，TypeScript 会在这里
 * 报错，提醒实现者补齐对应 provider 的创建逻辑。
 */
function assertNeverProvider(provider: never): never {
  throw new AgentLoomError(`Unsupported AGENT_LOOM_PROVIDER: ${provider}.`);
}
