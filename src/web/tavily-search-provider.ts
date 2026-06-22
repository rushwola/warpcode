import { LoopForgeError } from "../utils/errors.js";
import { DEFAULT_WEB_TIMEOUT_MS, MAX_WEB_SEARCH_RESULTS } from "../tools/limits.js";
import type { SearchOptions, SearchProvider, SearchResult } from "./search-provider.js";

/** Tavily 默认 API 地址；可被 baseUrl 覆盖（代理 / 自建网关 / 国内中转）。 */
const TAVILY_DEFAULT_URL = "https://api.tavily.com/search";

export type TavilySearchProviderOptions = {
  apiKey: string;
  /** 可选：覆盖默认地址。 */
  baseUrl?: string;
};

/**
 * Tavily 搜索 provider 适配器。
 *
 * 它把 Tavily 的专属请求 / 响应格式翻译成 LoopForge 统一的 SearchResult，
 * 让上层工具完全不感知 Tavily 的字段约定。使用 Node 22 内置 fetch，不引入 HTTP 库。
 */
export class TavilySearchProvider implements SearchProvider {
  readonly id = "tavily" as const;

  private readonly apiKey: string;
  private readonly url: string;

  constructor(options: TavilySearchProviderOptions) {
    this.apiKey = options.apiKey;
    this.url = options.baseUrl?.trim() || TAVILY_DEFAULT_URL;
  }

  async search(query: string, options?: SearchOptions): Promise<SearchResult[]> {
    /** Tavily 的结果数量上限，受 LoopForge 统一上限约束。 */
    const maxResults = Math.min(options?.maxResults ?? MAX_WEB_SEARCH_RESULTS, MAX_WEB_SEARCH_RESULTS);

    /**
     * 对网络层错误带退避重试。
     *
     * 访问海外搜索 API 时，常出现 ECONNRESET / "fetch failed" 这类瞬时连接错误（链路抖动、
     * 中间设备重置连接等）。这类故障立刻重试可能仍落在同一个“坏窗口”，因此每次重试前递增等待，
     * 给网络一点恢复时间。只对网络错误重试，不对超时和 HTTP 状态错误（如 401/429）重试——
     * 那类错误重试也不会变好。
     */
    const backoffsMs = [0, 300, 800];
    let lastError: unknown;
    for (const waitMs of backoffsMs) {
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      try {
        return await this.searchOnce(query, maxResults, options);
      } catch (error) {
        if (error instanceof TavilyNetworkError) {
          lastError = error;
          continue;
        }
        throw error;
      }
    }

    throw new LoopForgeError(`Tavily search request failed: ${normalizeError(lastError)}`);
  }

  /** 单次搜索请求；网络层失败抛 TavilyNetworkError，供上层决定是否重试。 */
  private async searchOnce(
    query: string,
    maxResults: number,
    options?: SearchOptions,
  ): Promise<SearchResult[]> {
    /**
     * 用 AbortController 实现请求超时。
     *
     * Node 的 fetch 不带默认超时，必须自己控制，避免搜索请求长时间挂起拖住 agent。
     */
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_WEB_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          /** Tavily 用 body 里的 api_key 鉴权。 */
          api_key: this.apiKey,
          query,
          max_results: maxResults,
          /** 透传域名过滤；Tavily 用 snake_case 字段名。 */
          ...(options?.allowedDomains ? { include_domains: options.allowedDomains } : {}),
          ...(options?.blockedDomains ? { exclude_domains: options.blockedDomains } : {}),
        }),
        signal: controller.signal,
      });
    } catch (error) {
      /** 超时单独报错，不重试（已经等满 timeout，再等一次意义不大）。 */
      if (error instanceof Error && error.name === "AbortError") {
        throw new LoopForgeError(`Tavily search timed out after ${DEFAULT_WEB_TIMEOUT_MS}ms.`);
      }
      /** 其余网络错误标记为可重试。 */
      throw new TavilyNetworkError(normalizeError(error));
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new LoopForgeError(`Tavily search failed with HTTP ${response.status}.`);
    }

    const data = (await response.json()) as TavilyResponse;
    return translateResults(data);
  }
}

/** Tavily 响应的最小结构；只声明我们用到的字段。 */
type TavilyResponse = {
  results?: Array<{
    title?: string;
    url?: string;
    content?: string;
  }>;
};

/**
 * 把 Tavily 响应翻译成统一 SearchResult。
 *
 * 这是适配器的核心：Tavily 的 content 字段统一映射成 snippet，缺失字段用空串兜底，
 * 保证上层拿到的永远是稳定结构。
 */
function translateResults(data: TavilyResponse): SearchResult[] {
  if (!Array.isArray(data.results)) {
    return [];
  }

  return data.results.map((item) => ({
    title: item.title ?? "",
    url: item.url ?? "",
    snippet: item.content ?? "",
  }));
}

function normalizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 退避等待。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 网络层瞬时错误（如冷启动连接失败）。
 *
 * 用一个独立错误类型把“可重试的网络错误”和“不该重试的错误”（超时、HTTP 状态错误）区分开，
 * 让 search 的重试逻辑只针对这一类。
 */
class TavilyNetworkError extends Error {}

