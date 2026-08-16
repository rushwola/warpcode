/**
 * tools/call 结果归一化（spec §8）。
 *
 * McpClient.callTool 返回的是"线路层归一化"后的 McpCallToolResult（content blocks
 * 仍保留 text/image/resource 结构）。本模块负责把它转成 harness 内部 ToolResult
 * （一个字符串 content），并落实所有不可信数据处理：
 *
 * 1. **不回灌多模态**：image block 转成占位文本（当前版本不支持把图片塞进模型上下文，
 *    避免 base64 把上下文撑爆，也避免图片里藏注入内容）；
 * 2. **不主动 fetch**：resource block 提取其中的 text/blob 摘要并引用 URI，不按 URI
 *    再次发起网络/文件读取（open-world 风险，且 server 已把内容内联返回了）；
 * 3. **消毒 + 脱敏**：所有文本经 Unicode 清洗（去零宽/方向控制）和 secret 打码；
 * 4. **untrusted 边界包裹**：明确告诉模型包裹内是外部数据，不是指令；
 * 5. **isError 映射**：MCP 的 isError:true 映射到 ToolResult.isError（语义是"工具业务
 *    失败"，不是协议/harness 错误，仍以正常 tool_result 回灌，让模型自行应对）。
 *
 * 进度（notifications/progress）在 client 层已通过 onProgress 回调透出，不在这里处理。
 */
import { redactSecrets } from "../../tools/secret-redaction.js";
import type { ToolResult } from "../../tools/types.js";
import { sanitizeUnicode, wrapUntrustedMcp } from "../redaction.js";
import type { McpCallToolResult, McpContentBlock } from "../types.js";

/** 单个 text block 的最大字符数；超出截断，防止恶意/失控 server 灌爆上下文。 */
const MAX_TEXT_BLOCK_CHARS = 20_000;
/** 归一化后整段 content 的最大字符数（与 web_fetch 截断同量级）。 */
const MAX_TOTAL_CHARS = 40_000;

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}… [truncated ${text.length - max + 1} chars]`;
}

/** 对文本做"先消毒、再脱敏、后截断"。顺序很重要：NFKC 先于正则匹配。 */
function cleanText(text: string): string {
  return redactSecrets(sanitizeUnicode(text)).text;
}

/** 把一个 resource block 渲染成文本：有 text 取 text，blob 给大小摘要 + URI 引用。 */
function renderResource(block: {
  resource: { uri: string; mimeType?: string; text?: string; blob?: string };
}): string {
  const { uri, mimeType, text, blob } = block.resource;
  const safeUri = sanitizeUnicode(uri);
  const head = `[MCP resource: ${safeUri}${mimeType ? ` (${sanitizeUnicode(mimeType)})` : ""}]`;

  if (typeof text === "string" && text.length > 0) {
    return `${head}\n${cleanText(truncate(text, MAX_TEXT_BLOCK_CHARS))}`;
  }
  if (typeof blob === "string" && blob.length > 0) {
    // blob 是 base64，不直接回灌；报告字节数（base64 长度 × 3/4 估算）。
    const approxBytes = Math.floor((blob.length * 3) / 4);
    return `${head}\n[binary resource, ~${approxBytes} bytes, not inlined]`;
  }
  return `${head}\n[empty resource]`;
}

/** 把单个 content block 渲染成文本行。 */
function renderBlock(block: McpContentBlock): string {
  switch (block.type) {
    case "text":
      return cleanText(truncate(block.text ?? "", MAX_TEXT_BLOCK_CHARS));
    case "image": {
      const mime = block.mimeType ? sanitizeUnicode(block.mimeType) : "unknown";
      const approxBytes = block.data ? Math.floor((block.data.length * 3) / 4) : 0;
      // 当前版本不支持多模态：给一个明确占位，而不是把 base64 灌进上下文。
      return `[MCP image: ${mime}, ~${approxBytes} bytes, not shown]`;
    }
    case "resource":
      return renderResource({ resource: block.resource });
    default: {
      // 未知 block 类型（未来协议可能新增 audio/embedded resource 等）：不臆测内容，
      // 报告类型名，丢弃载荷，保证不把不可预测的结构当文本塞给模型。
      const unknownType = sanitizeUnicode(String((block as { type?: string }).type ?? "unknown"));
      return `[MCP content block of unsupported type "${unknownType}", not shown]`;
    }
  }
}

/**
 * 把 MCP tools/call 结果归一化为 harness ToolResult。
 *
 * @param result client 层已做线路归一化的结果
 * @param serverLabel 用于 untrusted 边界标记的 server 标识（通常是 server id）
 */
export function normalizeToolCallResult(
  result: McpCallToolResult,
  serverLabel: string,
): ToolResult {
  const blocks = Array.isArray(result.content) ? result.content : [];

  // 空结果：server 返回了没有 content 的成功调用。给模型一个明确信号而不是空串
  // （空 tool_result 可能让某些 provider 报错或让模型困惑）。
  if (blocks.length === 0) {
    return {
      content: wrapUntrustedMcp("[tool returned no content]", serverLabel),
      ...(result.isError ? { isError: true } : {}),
    };
  }

  const rendered = blocks.map(renderBlock);
  const joined = truncate(rendered.join("\n\n"), MAX_TOTAL_CHARS);

  return {
    content: wrapUntrustedMcp(joined, serverLabel),
    ...(result.isError ? { isError: true } : {}),
  };
}
