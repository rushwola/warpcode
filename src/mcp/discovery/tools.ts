/**
 * Tools 发现：把 client.listTools() 返回的原始线路数据清洗、归类为内部
 * McpToolDescriptor（spec §7.1）。
 *
 * 处理内容：
 * - 递归 Unicode 清洗工具名/描述/schema（防隐藏字符/homograph 注入）；
 * - 读取 annotations（readOnlyHint/idempotentHint/destructiveHint/openWorldHint/title）；
 * - 读取 `_meta`：`warpcode/alwaysLoad` 或 `anthropic/alwaysLoad` → 跳过 deferred；
 *   `warpcode/searchHint` / `anthropic/searchHint` → 加入 ToolSearch 索引。
 *
 * 本模块只做数据整形，不做投影（投影在 projection.ts）也不做注册（registry.ts）。
 */
import { recursivelySanitizeUnicode } from "../redaction.js";
import type { McpToolAnnotations, McpToolDescriptor } from "../types.js";

/** tools/list 线路上的单个工具（含未清洗字段和 _meta）。 */
type RawMcpTool = {
  name?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: unknown;
  _meta?: unknown;
};

/**
 * 把一批原始工具描述符转换为内部形态。
 * 非法工具（名字缺失/非字符串）被跳过——单个坏工具不应让整个 server 发现失败。
 */
export function parseToolList(rawTools: unknown): McpToolDescriptor[] {
  if (!Array.isArray(rawTools)) return [];
  const result: McpToolDescriptor[] = [];
  for (const raw of rawTools) {
    const parsed = parseOne(raw as RawMcpTool);
    if (parsed) result.push(parsed);
  }
  return result;
}

function parseOne(raw: RawMcpTool): McpToolDescriptor | undefined {
  // 先递归清洗整个对象（name/description/schema 里的字符串都过一遍）。
  const clean = recursivelySanitizeUnicode(raw) as RawMcpTool;

  if (typeof clean.name !== "string" || clean.name.trim() === "") return undefined;

  const descriptor: McpToolDescriptor = {
    name: clean.name,
    inputSchema: clean.inputSchema ?? { type: "object" },
  };

  if (typeof clean.description === "string" && clean.description.trim() !== "") {
    descriptor.description = clean.description;
  }

  const annotations = parseAnnotations(clean.annotations);
  if (annotations) descriptor.annotations = annotations;

  const meta = parseMeta(clean._meta);
  if (meta.alwaysLoad) descriptor.alwaysLoad = true;
  if (meta.searchHint) descriptor.searchHint = meta.searchHint;

  return descriptor;
}

function parseAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const a = raw as Record<string, unknown>;
  const result: McpToolAnnotations = {};
  if (typeof a.readOnlyHint === "boolean") result.readOnlyHint = a.readOnlyHint;
  if (typeof a.destructiveHint === "boolean") result.destructiveHint = a.destructiveHint;
  if (typeof a.idempotentHint === "boolean") result.idempotentHint = a.idempotentHint;
  if (typeof a.openWorldHint === "boolean") result.openWorldHint = a.openWorldHint;
  if (typeof a.title === "string") result.title = a.title;
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseMeta(raw: unknown): { alwaysLoad?: boolean; searchHint?: string } {
  if (!raw || typeof raw !== "object") return {};
  const m = raw as Record<string, unknown>;
  const alwaysLoad =
    m["warpcode/alwaysLoad"] === true || m["anthropic/alwaysLoad"] === true;
  const searchHintRaw = m["warpcode/searchHint"] ?? m["anthropic/searchHint"];
  const searchHint = typeof searchHintRaw === "string" ? searchHintRaw : undefined;
  return { alwaysLoad: alwaysLoad || undefined, searchHint };
}
