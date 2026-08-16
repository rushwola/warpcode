/**
 * MCP 动态段注入（spec §3.6 / §12）。
 *
 * 与 injectTodoState 同构：在上下文裁剪之后，往 messages 末尾追加一条独立的
 * role:"system" 尾消息，列出本会话**尚未加载**的 deferred MCP 工具（名字 + 一句话
 * 描述），引导模型用 `tool_search` 检索并加载完整 schema。同时把各已连接 server 的
 * instructions 拼进来（Step 12 起由 registry 提供，这里只负责渲染）。
 *
 * 为什么是尾消息而不是静态 system prompt：
 * - 已加载集合随会话变化（tool_search 结果即加载），是动态内容，不能进缓存前缀；
 * - 追加到末尾不打断 assistant(tool_calls)→user(tool_result) 配对（同 todo 的理由）；
 * - 静态 MCP"教育段"（priority=52）讲怎么用 tool_search，是不变的，放 system-prompt。
 *
 * 本模块是纯函数：输入已由调用方（assembler，依据自适应阈值 + 已加载集合）筛好的
 * 条目和 instructions 文本，输出新消息数组，不做副作用、不持有 registry 引用。
 */
import type { LlmMessage } from "../llm/provider.js";
import { generateMessageId } from "../llm/message-id.js";
import { sanitizeUnicode } from "../mcp/redaction.js";
import type { ToolSearchEntry } from "../mcp/search.js";

/** 单行描述的最大字符数，超出截断，避免某个 server 写一大段把清单撑爆。 */
const MAX_DESCRIPTION_LINE = 100;

/**
 * 把一个 deferred 工具条目渲染成清单里的一行：`- <fullName>: <description>`。
 *
 * 描述经 Unicode 清洗（去零宽/方向控制）、压成单行、截断；没有描述就只列名字。
 * 名字本身也清洗一遍——它来自 server 自报，是不可信数据。
 */
function renderEntryLine(entry: ToolSearchEntry): string {
  const name = sanitizeUnicode(entry.fullName).trim();
  const rawDesc = (entry.description ?? "").replace(/\s+/g, " ").trim();
  const desc = sanitizeUnicode(rawDesc);
  const clipped = desc.length > MAX_DESCRIPTION_LINE
    ? `${desc.slice(0, MAX_DESCRIPTION_LINE - 1)}…`
    : desc;
  return clipped ? `- ${name}: ${clipped}` : `- ${name}`;
}

/** injectMcpState 的输入：要列出的未加载 deferred 条目 + server instructions 文本。 */
export type McpInjectionInput = {
  /** 需要在延迟清单里列出的、尚未加载的 deferred 工具条目（已由调用方过滤）。 */
  deferredEntries: ToolSearchEntry[];
  /** 各已连接 server 的 instructions 拼接文本（已清洗、已截断）；无则空串。 */
  instructions: string;
};

/**
 * MCP 注入数据来源（窄接口，McpRegistry 在 Step 11 实现）。
 *
 * assembler 只依赖这个接口，不反向依赖 registry，避免 prompt ↔ mcp 循环。
 * buildInjection 接收会话级已加载集合，由实现方结合自适应阈值（§3.7）决定：
 * - 全量实体化（工具少/schema 小）时：返回的 effectiveLoaded 应包含全部 MCP 工具名
 *   （于是所有 MCP schema 都导出），deferredEntries 为空；
 * - 延迟加载时：effectiveLoaded = 传入的 sessionLoaded，deferredEntries = 未加载项。
 */
export interface McpPromptSource {
  buildInjection(sessionLoaded: Set<string>): {
    /** 本轮真正要导出完整 schema 的工具名集合（传给 toLlmToolDefinitions）。 */
    effectiveLoaded: Set<string>;
    /** 尾消息延迟清单与 instructions 数据。 */
    injection: McpInjectionInput;
  };
}

/**
 * 注入 MCP 延迟清单 + server instructions 尾消息。
 *
 * @param messages 裁剪后的消息数组
 * @param input 已筛好的 deferred 条目与 instructions
 * @returns 追加了 system 消息的新数组；没有可列内容时返回原数组引用
 */
export function injectMcpState(
  messages: LlmMessage[],
  input: McpInjectionInput,
): LlmMessage[] {
  const entries = input.deferredEntries;
  const instructions = input.instructions.trim();

  // 既没有未加载工具、也没有 instructions：不注入，返回原引用（调用方据此判断是否记段）。
  if (entries.length === 0 && !instructions) return messages;

  const sections: string[] = [];

  if (entries.length > 0) {
    const lines = entries.map(renderEntryLine);
    sections.push(
      `【可用的 MCP 工具（延迟加载）】\n` +
        `下面这些工具当前只暴露了名字和一句话描述，尚未把完整参数 schema 发给你。` +
        `需要使用某个工具时，先调用 \`tool_search\`（传入关键词或 "select:<工具全名>"），` +
        `命中后它的完整 schema 会在下一轮出现，然后你才能真正调用它。\n\n` +
        `${lines.join("\n")}`,
    );
  }

  if (instructions) {
    sections.push(`【MCP Server 使用说明】\n${instructions}`);
  }

  const message: LlmMessage = {
    id: generateMessageId(),
    role: "system",
    content: [
      {
        type: "text",
        text: sections.join("\n\n"),
      },
    ],
  };

  return [...messages, message];
}
