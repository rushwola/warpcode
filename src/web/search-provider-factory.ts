import { AgentLoomError } from "../utils/errors.js";
import type { SearchProvider, SearchProviderId } from "./search-provider.js";
import { TavilySearchProvider } from "./tavily-search-provider.js";

/**
 * 创建搜索 provider 所需的最小配置。
 *
 * 与 LLM provider 工厂同构：只接收构造 provider 需要的字段。baseUrl 可选，
 * 不传时由具体 provider 使用内置默认地址。
 */
export type SearchProviderFactoryConfig = {
  provider: SearchProviderId;
  apiKey: string;
  baseUrl?: string;
};

/**
 * 根据配置创建 AgentLoom 内部统一的搜索 provider。
 *
 * 这是 v0.6.1 的轻量 factory，镜像 src/llm/factory.ts：只把 provider 创建入口收敛到一处，
 * 新增搜索服务时只在这里加一个 case，工具主流程不动。未实现的 provider 给出明确错误。
 */
export function createSearchProvider(config: SearchProviderFactoryConfig): SearchProvider {
  switch (config.provider) {
    case "tavily":
      return new TavilySearchProvider({
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
      });

    case "custom":
      throw new AgentLoomError("AGENT_LOOM_WEB_SEARCH_PROVIDER=custom is not implemented yet.");

    default:
      return assertNeverProvider(config.provider);
  }
}

/**
 * 搜索 provider 类型的穷尽性检查。
 *
 * 如果后续给 SearchProviderId 增加新取值但忘记更新 createSearchProvider，TypeScript 会在这里
 * 报错，提醒实现者补齐对应 provider 的创建逻辑。
 */
function assertNeverProvider(provider: never): never {
  throw new AgentLoomError(`Unsupported AGENT_LOOM_WEB_SEARCH_PROVIDER: ${provider}.`);
}
