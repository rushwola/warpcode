/**
 * ToolSearch 词法加权评分（spec §3.3.1）。
 *
 * 刻意不引入 embedding/FTS/向量依赖（保持 provider-independent、零额外依赖）：
 * 规模只有几百个工具，O(N×tokens) 遍历是微秒级。评分可解释、可单测、跨 provider 一致。
 *
 * 本模块是纯函数：输入工具条目列表与 query，输出排序后的命中条目及分数。
 * "结果即加载"的副作用（写 loadedMcpTools）由调用方（tool_search 工具）负责。
 */

/** 一个可被 tool_search 检索的工具条目（投影层/registry 提供）。 */
export type ToolSearchEntry = {
  /** 完整工具名，如 mcp__github__create_issue。 */
  fullName: string;
  /** 一句话描述（已清洗）。 */
  description?: string;
  /** server 作者在 _meta 里提供的额外关键词。 */
  searchHint?: string;
  /** 完整 inputSchema（命中后随结果返回给模型）。 */
  inputSchema: unknown;
  /** 是否 alwaysLoad（影响清单展示，不影响搜索）。 */
  alwaysLoad?: boolean;
};

export type ScoredTool = {
  entry: ToolSearchEntry;
  score: number;
};

/** 把工具名按 __ 和 _ 拆成小写 token。 */
export function tokenizeName(fullName: string): string[] {
  return fullName
    .toLowerCase()
    .split(/[_\s]+/)
    .filter((token) => token.length > 0);
}

/** 把 query 拆成小写 token（按空白/标点）。 */
export function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,.;:!?"'/\\()\[\]{}<>-]+/)
    .filter((token) => token.length > 0);
}

/**
 * 对单个工具评分。
 *
 * 权重（spec §3.3.1，顺序即偏序）：
 * - query 整串子串出现在工具名：+10
 * - 所有 query token 都命中工具名 token 集合：+8
 * - 单个 token 命中工具名 token：+3/个
 * - query token 是某个名字 token 的前缀：+2/个
 * - token 命中 searchHint：+2/个
 * - token 命中 description：+1/个
 */
export function scoreTool(entry: ToolSearchEntry, query: string): number {
  const q = query.toLowerCase().trim();
  if (!q) return 0;

  const nameTokens = new Set(tokenizeName(entry.fullName));
  const nameLower = entry.fullName.toLowerCase();
  const queryTokens = tokenizeQuery(query);
  if (queryTokens.length === 0) return 0;

  let score = 0;

  // 整串子串出现在工具名。
  if (nameLower.includes(q)) score += 10;

  // 所有 query token 都命中名字 token 集合。
  const allNameHits = queryTokens.every((qt) => nameTokens.has(qt));
  if (allNameHits) score += 8;

  let nameTokenHits = 0;
  let prefixHits = 0;
  for (const qt of queryTokens) {
    if (nameTokens.has(qt)) nameTokenHits++;
    for (const nt of nameTokens) {
      if (nt.startsWith(qt)) {
        prefixHits++;
        break;
      }
    }
  }
  score += nameTokenHits * 3;
  score += prefixHits * 2;

  const hint = entry.searchHint?.toLowerCase() ?? "";
  if (hint) {
    let hintHits = 0;
    for (const qt of queryTokens) if (hint.includes(qt)) hintHits++;
    score += hintHits * 2;
  }

  const desc = entry.description?.toLowerCase() ?? "";
  if (desc) {
    let descHits = 0;
    for (const qt of queryTokens) if (desc.includes(qt)) descHits++;
    score += descHits;
  }

  return score;
}

/**
 * 评分并返回 top-N 命中（score > 0）。
 *
 * 同分按工具名字母序升序，保证结果确定性、可测试。
 */
export function searchTools(
  entries: ToolSearchEntry[],
  query: string,
  maxResults = 5,
): ScoredTool[] {
  const scored: ScoredTool[] = entries
    .map((entry) => ({ entry, score: scoreTool(entry, query) }))
    .filter((s) => s.score > 0);

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.entry.fullName.localeCompare(b.entry.fullName);
  });

  return scored.slice(0, maxResults);
}

/** 精确选择模式（query 以 "select:" 开头）：按全名确定性查找。 */
export function selectExact(entries: ToolSearchEntry[], fullName: string): ToolSearchEntry | undefined {
  const trimmed = fullName.trim();
  return entries.find((e) => e.fullName === trimmed);
}

/**
 * tool_search 工具的数据来源（窄接口）。
 *
 * McpRegistry 实现它：返回所有可被检索的 deferred MCP 工具条目（含完整 inputSchema，
 * 命中后随结果回给模型）。alwaysLoad 工具不需要进这个索引——它们始终以完整 schema 导出。
 * 用窄接口避免 tools/ 层反向依赖 registry。
 */
export interface ToolSearchIndex {
  searchEntries(): ToolSearchEntry[];
}
