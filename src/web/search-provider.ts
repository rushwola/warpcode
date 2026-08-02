/**
 * AgentLoom 内部统一的搜索抽象。
 *
 * 这一层的作用和 src/llm/provider.ts 完全同构：harness 只依赖这里定义的统一接口和数据结构，
 * 不关心底层是 Tavily / Brave / SerpAPI。各家搜索服务返回的 JSON 字段名和嵌套层级都不同，
 * 由各自的 SearchProvider 实现负责翻译成统一的 SearchResult，差异不泄漏到工具主流程。
 */

/**
 * 支持的搜索服务商。
 *
 * v0.6.1 首发只实现 tavily；custom 作为占位，未实现时由工厂报明确错误。
 */
export type SearchProviderId = "tavily" | "custom";

/**
 * 统一的单条搜索结果，与具体服务商无关。
 *
 * 不同服务的原始字段会被翻译到这三个字段，例如 Tavily 的 content、Brave 的 description
 * 都统一映射成 snippet。
 */
export type SearchResult = {
  /** 结果标题。 */
  title: string;
  /** 结果网址，供模型后续交给 web_fetch 抓正文。 */
  url: string;
  /** 摘要片段；统一叫 snippet，不管原始字段叫 content / description / snippet。 */
  snippet: string;
};

/**
 * 一次搜索的可选参数。
 *
 * 这些字段为后续细化预留：v0.6.1 的工具会把它们透传给 provider，provider 可按能力实现。
 */
export type SearchOptions = {
  /** 只保留这些域名的结果。 */
  allowedDomains?: string[];
  /** 排除这些域名的结果。 */
  blockedDomains?: string[];
  /** 最多返回多少条结果；provider 应在自身上限内裁剪。 */
  maxResults?: number;
};

/**
 * 搜索 provider 的统一接口。
 *
 * 工具主流程只依赖这个接口；各家专属 JSON 的翻译、HTTP 细节、鉴权都封装在具体实现里。
 */
export interface SearchProvider {
  /** provider 标识，用于日志 / 调试。 */
  id: SearchProviderId;

  /**
   * 执行一次搜索，返回归一化后的统一结果列表。
   *
   * 实现需自行处理 timeout、鉴权和结果数量上限，并把各家原始字段翻译成 SearchResult。
   */
  search(query: string, options?: SearchOptions): Promise<SearchResult[]>;
}
