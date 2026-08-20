/**
 * LSP 结果格式化：把归一化的位置/符号/hover 转成模型可读的紧凑文本。
 *
 * 模型最终消费 ToolResult.content 字符串。这里刻意不输出 JSON：`path:line:col — 上下文`
 * 的形式对代码定位更省 token、更易点击（VSCode UI 可识别为链接）。路径输出相对于
 * workspace root，必要时调用方先做相对化。
 */
import path from "node:path";

import type { LspCallItem, LspDocumentSymbol, LspHover, LspLocation, LspWorkspaceSymbol } from "./types.js";

/** SymbolKind 数值 → 可读标签（LSP 规范枚举）。 */
const SYMBOL_KIND_LABELS = [
  "file", "module", "namespace", "package", "class", "method", "property", "field",
  "constructor", "enum", "interface", "function", "variable", "constant", "string",
  "number", "boolean", "array", "object", "key", "null", "enum member", "struct",
  "event", "operator", "type parameter",
];

/**
 * lsp 工具 kind 过滤词 → 一个或多个 LSP SymbolKind 数值。
 *
 * 用户友好的类别名映射到协议数值（注意数值是 1-based）。"type" 是宽类别，覆盖
 * 所有类型形态（class/interface/struct/enum/typeParameter）；其余是精确单值。
 */
const KIND_FILTER_VALUES: Record<string, number[]> = {
  class: [5],
  interface: [11],
  function: [12],
  method: [6],
  variable: [13],
  enum: [10],
  struct: [23],
  type: [5, 11, 23, 10, 26], // class/interface/struct/enum/type parameter
};

/** 解析 kind 过滤词为 SymbolKind 数值集合；未知词返回 null（调用方据此报错）。 */
export function parseKindFilter(kind: string): Set<number> | null {
  const values = KIND_FILTER_VALUES[kind.toLowerCase()];
  return values ? new Set(values) : null;
}

/** 把一组 Location 格式化成多行 `path:line:col` 列表。 */
export function formatLocations(locations: LspLocation[], workspaceRoot: string): string {
  if (locations.length === 0) return "No results.";
  return locations
    .map((loc) => {
      const rel = toRelative(loc.path, workspaceRoot);
      return `${rel}:${loc.line + 1}:${loc.character + 1}`;
    })
    .join("\n");
}

/** 调用层级项格式化为 `symbol name — path:line:col`。 */
export function formatCallItems(items: LspCallItem[], workspaceRoot: string): string {
  if (items.length === 0) return "No call relationships found.";
  return items
    .map((item) => {
      const rel = toRelative(item.location.path, workspaceRoot);
      const kind = SYMBOL_KIND_LABELS[item.kind - 1] ?? "symbol";
      return `- ${item.name} (${kind}) — ${rel}:${item.location.line + 1}:${item.location.character + 1}`;
    })
    .join("\n");
}

/** hover 结果：直接返回 markdown 文本（多 server 时用分隔线拼接）。 */
export function formatHover(hovers: LspHover[]): string {
  if (hovers.length === 0) return "No hover information available.";
  return hovers.map((h) => h.text).filter(Boolean).join("\n\n---\n\n");
}

/** workspace/symbol 结果：`name (kind) [container] — path:line:col`，比 formatLocations 多带符号名与类型。 */
export function formatWorkspaceSymbols(symbols: LspWorkspaceSymbol[], workspaceRoot: string): string {
  if (symbols.length === 0) return "No results.";
  return symbols
    .map((s) => {
      const rel = toRelative(s.path, workspaceRoot);
      const kind = SYMBOL_KIND_LABELS[s.kind - 1] ?? "symbol";
      const container = s.containerName ? ` [in ${s.containerName}]` : "";
      return `- ${s.name} (${kind})${container} — ${rel}:${s.line + 1}:${s.character + 1}`;
    })
    .join("\n");
}

/** documentSymbol 树：缩进展示名字 + kind + 行号。 */
export function formatDocumentSymbol(symbols: LspDocumentSymbol[], workspaceRoot: string, filePath: string): string {
  if (symbols.length === 0) return "No symbols found.";
  const rel = toRelative(filePath, workspaceRoot);
  const lines: string[] = [`Symbols in ${rel}:`];
  const walk = (nodes: LspDocumentSymbol[], depth: number) => {
    for (const node of nodes) {
      const indent = "  ".repeat(depth);
      const kind = SYMBOL_KIND_LABELS[node.kind - 1] ?? `kind${node.kind}`;
      const detail = node.detail ? ` ${node.detail}` : "";
      lines.push(`${indent}- ${node.name} (${kind})${detail} [${node.range.startLine + 1}:${node.range.startCharacter + 1}]`);
      walk(node.children, depth + 1);
    }
  };
  walk(symbols, 0);
  return lines.join("\n");
}

function toRelative(target: string, workspaceRoot: string): string {
  const rel = path.relative(workspaceRoot, target);
  // 跨盘/工作区外时回退绝对路径。
  return rel.startsWith("..") ? target : rel;
}
