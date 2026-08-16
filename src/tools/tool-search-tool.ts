/**
 * tool_search 元工具（spec §3）。
 *
 * 常驻内置工具（deferred:false），让模型在"延迟加载"模式下发现并加载 MCP 工具：
 * - 默认情况下，MCP 工具只把"名字 + 一句话描述"列在尾消息的延迟清单里，完整
 *   inputSchema 不进模型请求的 tools 数组（省 token、避免工具菜单爆炸）；
 * - 模型调用 tool_search 传入关键词（或 "select:<全名>" 精确加载），本工具在
 *   registry 提供的索引上评分、返回命中工具的完整 schema；
 * - "结果即加载"：命中的工具名写进会话级 loadedMcpTools 集合，下一轮 assembler
 *   据此把它们的完整 schema 导出给模型，模型随后才能真正发起 tool_call。
 *
 * 本工具本身不持有 MCP 连接状态，只依赖构造期注入的 ToolSearchIndex（数据来源）
 * 和运行期 context.sessionState.mcp（写入加载集合），保持 tools/ 层不反向依赖
 * mcp/registry。
 */
import type { McpSessionState } from "../session/state-types.js";
import { searchTools, selectExact, type ToolSearchIndex } from "../mcp/search.js";
import { sanitizeUnicode } from "../mcp/redaction.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

const inputSchema = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description:
        "搜索关键词，或用 'select:<工具全名>' 精确加载某个已知工具。" +
        "关键词按工具名/描述/searchHint 做词法加权评分。",
    },
    max_results: {
      type: "number",
      description: "最多返回多少个命中工具（默认 5，上限 20）。",
    },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

/** "select:<全名>" 前缀，用于精确加载路径。 */
const SELECT_PREFIX = "select:";
const DEFAULT_MAX_RESULTS = 5;
const HARD_MAX_RESULTS = 20;

/**
 * 把单个命中工具渲染成 `<function>` 文本块回给模型。
 *
 * 用 XML 风格标签包裹 schema，让模型清晰知道"这个工具现在可用了"及其参数结构。
 * schema 已在 discovery 阶段递归清洗过，这里再对 name/description 做一次防御性清洗。
 */
function renderFunctionBlock(entry: {
  fullName: string;
  description?: string;
  inputSchema: unknown;
}): string {
  const name = sanitizeUnicode(entry.fullName).trim();
  const description = sanitizeUnicode((entry.description ?? "").replace(/\s+/g, " ").trim());
  // inputSchema 是 server 自报的 JSON；直接序列化即可，模型读 JSON 来构造参数。
  const schema = JSON.stringify(entry.inputSchema ?? { type: "object" });
  return [
    `<function name="${name}">`,
    description ? `<description>${description}</description>` : "",
    `<parameters>${schema}</parameters>`,
    `</function>`,
  ].filter((line) => line.length > 0).join("\n");
}

/** 从运行时上下文取出 mcp 会话状态的窄接口。 */
function getMcpState(context: { sessionState?: { mcp?: McpSessionState } }): McpSessionState | undefined {
  return context.sessionState?.mcp;
}

/**
 * 构造 tool_search 工具定义。
 *
 * @param index 延迟工具索引（McpRegistry 实现，bootstrap 注入）
 */
export function createToolSearchTool(index: ToolSearchIndex): ToolDefinition {
  return {
    name: "tool_search",
    description:
      "Search for available MCP tools by keyword and load their full parameter schema. " +
      "MCP tools are listed by name only (deferred); call this to materialize a tool's schema " +
      "before you can call it. Use 'select:<full_tool_name>' to load an exact known tool. " +
      "After a successful search, the matched tools become callable starting on the next turn.",
    inputSchema: inputSchema as unknown as JsonSchema,
    isReadOnly: true,
    isConcurrencySafe: true,

    async run(input, context): Promise<ToolResult> {
      const mcpState = getMcpState(context);
      if (!mcpState) {
        return {
          content: "Error: MCP session state is not available. tool_search is disabled in this context.",
          isError: true,
        };
      }

      const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const query = typeof raw.query === "string" ? raw.query.trim() : "";
      if (!query) {
        return { content: "Error: query is required and must be a non-empty string.", isError: true };
      }

      // max_results 防御性钳制：模型可能传非法值（负数、超大、字符串）。
      let maxResults = DEFAULT_MAX_RESULTS;
      if (typeof raw.max_results === "number" && Number.isFinite(raw.max_results)) {
        maxResults = Math.max(1, Math.min(HARD_MAX_RESULTS, Math.floor(raw.max_results)));
      }

      const allEntries = index.searchEntries();

      // 精确加载路径：query 以 "select:" 开头时，按全名确定性查找，不评分。
      let hits: { fullName: string; description?: string; inputSchema: unknown }[];
      if (query.toLowerCase().startsWith(SELECT_PREFIX)) {
        const fullName = query.slice(SELECT_PREFIX.length).trim();
        const exact = selectExact(allEntries, fullName);
        hits = exact ? [exact] : [];
      } else {
        hits = searchTools(allEntries, query, maxResults).map((s) => s.entry);
      }

      if (hits.length === 0) {
        return {
          content:
            `No MCP tools matched "${query}". Try different keywords, or list available tools ` +
            `from the deferred tools section. If you know the exact full name, use ` +
            `"select:<full_tool_name>".`,
        };
      }

      // 结果即加载：把命中工具写进会话级集合，下一轮 assembler 导出完整 schema。
      mcpState.markLoaded(hits.map((h) => h.fullName));

      const blocks = hits.map(renderFunctionBlock);
      const loaded = hits.map((h) => h.fullName).join(", ");
      const content = [
        `Loaded ${hits.length} tool(s): ${loaded}.`,
        `Their full schemas are now available on the next turn.`,
        ``,
        ...blocks,
      ].join("\n");

      return { content, metadata: { loadedTools: hits.map((h) => h.fullName) } };
    },
  };
}
