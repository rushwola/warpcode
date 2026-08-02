import { AgentLoomError } from "../utils/errors.js";
import { MAX_WEB_SEARCH_RESULTS } from "./limits.js";
import type { ApprovalStatus, JsonSchema, PreparedToolAction, ToolDefinition, ToolResult } from "./types.js";
import type { SearchProvider, SearchResult } from "../web/search-provider.js";

/**
 * web_search 工具的输入类型。
 *
 * v0.6.1 只接收查询词和可选域名过滤；不暴露分页、时间范围等扩展参数，保持最小。
 */
export type WebSearchInput = {
  /** 搜索查询词。 */
  query: string;
  /** 可选：只保留这些域名的结果。 */
  allowedDomains?: string[];
  /** 可选：排除这些域名的结果。 */
  blockedDomains?: string[];
};

/** 暴露给模型的 web_search 输入 schema。 */
export const webSearchInputSchema: JsonSchema = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description: "Search query to find relevant web pages.",
    },
    allowedDomains: {
      type: "array",
      items: { type: "string" },
      description: "Only include results from these domains.",
    },
    blockedDomains: {
      type: "array",
      items: { type: "string" },
      description: "Exclude results from these domains.",
    },
  },
  required: ["query"],
  additionalProperties: false,
};

/**
 * 创建 web_search 工具。
 *
 * 这里用工具工厂而非直接导出常量：搜索 provider 是运行时根据配置创建的依赖，必须通过闭包
 * 注入，工具自身不关心背后是 Tavily 还是别的服务。这与 bash 等无外部依赖的工具不同。
 */
export function createWebSearchTool(searchProvider: SearchProvider): ToolDefinition<WebSearchInput> {
  return {
    name: "web_search",
    description: "Search the web for relevant pages. Returns candidate sources (title / URL / snippet); use web_fetch to read a page.",
    inputSchema: webSearchInputSchema,
    /** 搜索会访问外部服务，标记为非只读，必须经过 PermissionGate。 */
    isReadOnly: false,
    /** 网络调用不保证并发安全，统一按副作用工具处理。 */
    isConcurrencySafe: false,

    async prepare(input): Promise<PreparedToolAction> {
      /** prepare 只校验输入、生成确认材料，不发起网络请求。真正搜索放在 commit。 */
      const parsed = parseWebSearchInput(input);

      return {
        prompt: {
          toolName: "web_search",
          message: buildConfirmMessage(parsed.query),
          /** query 字段让 CLI 在确认界面展示将要搜索的内容。 */
          query: parsed.query,
        },
        metadata: createPreparedMetadata(parsed.query),
        commit() {
          return runWebSearch(searchProvider, parsed);
        },
      };
    },
  };
}

/** 校验 web_search 输入。 */
function parseWebSearchInput(input: WebSearchInput): WebSearchInput {
  if (typeof input.query !== "string" || input.query.trim() === "") {
    throw new AgentLoomError("web_search requires a non-empty string query.");
  }

  return input;
}

/**
 * 构造确认文案。
 *
 * 对 query 做最小敏感信息检查：疑似包含本地路径或 secret 时，在确认文案里加警告，
 * 提醒用户这次搜索可能把本地信息发到外部服务。v0.6.1 不阻断，只提示。
 */
function buildConfirmMessage(query: string): string {
  const base = `Approve web search? ${query}`;
  return looksSensitive(query) ? `${base}\n[warning] query may contain local paths or secrets` : base;
}

/**
 * 最小敏感信息启发式判断。
 *
 * 只做粗粒度提示，不追求精确：命中绝对路径、home 目录、常见 secret 关键词等模式。
 */
function looksSensitive(query: string): boolean {
  return /(^|\s)(\/[^\s]+|~\/|[A-Za-z]:\\)/.test(query)
    || /\b(api[_-]?key|secret|token|password|passwd)\b/i.test(query);
}

/** 执行搜索并把结果格式化成回灌给模型的 ToolResult。 */
async function runWebSearch(searchProvider: SearchProvider, input: WebSearchInput): Promise<ToolResult> {
  /**
   * 把查询和过滤条件透传给 provider。
   *
   * maxResults 传入 AgentLoom 统一上限，provider 应在自身能力内裁剪；这里不感知具体是
   * Tavily 还是别的服务，差异由 provider 适配器内部处理。
   */
  const results = await searchProvider.search(input.query, {
    allowedDomains: input.allowedDomains,
    blockedDomains: input.blockedDomains,
    maxResults: MAX_WEB_SEARCH_RESULTS,
  });

  /**
   * 兜底截断。
   *
   * provider 理应已按 maxResults 裁剪，但不强制信任它（不同实现行为可能不一致），
   * 这里再按统一上限截一次，并据此标记 truncated，避免超量结果污染上下文。
   */
  const truncated = results.length > MAX_WEB_SEARCH_RESULTS;
  const shown = truncated ? results.slice(0, MAX_WEB_SEARCH_RESULTS) : results;

  return {
    /** content 是给模型阅读的候选来源列表文本。 */
    content: formatResults(input.query, shown, truncated),
    /** metadata 供 session log / 调试 / UI 使用，不直接作为模型阅读的主内容。 */
    metadata: {
      query: input.query,
      /** 实际返回给模型的来源条数（截断后）。 */
      sourceCount: shown.length,
      truncated,
      approvalStatus: "approved" satisfies ApprovalStatus,
    },
  };
}

/** 把候选来源渲染成模型可读的列表文本。 */
function formatResults(query: string, results: SearchResult[], truncated: boolean): string {
  if (results.length === 0) {
    return `No web search results for: ${query}`;
  }

  const lines = [`Web search results for: ${query}`, ""];

  results.forEach((result, index) => {
    lines.push(`${index + 1}. ${result.title || "(untitled)"}`);
    lines.push(`   ${result.url}`);
    if (result.snippet) {
      lines.push(`   ${result.snippet}`);
    }
  });

  if (truncated) {
    lines.push("", `[results truncated to first ${MAX_WEB_SEARCH_RESULTS}]`);
  }

  return lines.join("\n");
}

/** prepare 阶段的 metadata，尚未真正搜索。 */
function createPreparedMetadata(query: string): Record<string, unknown> {
  return {
    query,
    approvalStatus: "not_requested" satisfies ApprovalStatus,
  };
}
