/**
 * resources/read 结果归一化（spec §10）。
 *
 * 与 tool.ts 同属"把 MCP 内容块转成 harness ToolResult"，但 resource 有两个特殊处理：
 * 1. **文本 resource**：清洗 + 脱敏后内联回灌（仍包 untrusted 边界），截断到合理上限；
 * 2. **二进制 blob（base64）**：不落 base64 进上下文，解码后写到
 *    `<workspace>/.warpcode/tmp/mcp/<sanitized-name>`，把**文件路径**回给模型，
 *    让模型需要时用 read_file/bash 自己处理（图片、PDF、压缩包等）。
 *
 * 路径安全：文件名由 URI 末段 + URI 哈希派生，经白名单字符过滤，再用 Workspace.resolvePath
 * 约束在 workspace 内，杜绝 server 通过 URI 里的 `../` 写出工作区。
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Workspace } from "../../workspace/types.js";
import { redactSecrets } from "../../tools/secret-redaction.js";
import type { ToolResult } from "../../tools/types.js";
import { sanitizeUnicode, wrapUntrustedMcp } from "../redaction.js";
import type { McpReadResourceResult } from "../types.js";

/** 单个文本 resource 的最大内联字符数（超出截断）。 */
const MAX_TEXT_CHARS = 20_000;

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}… [truncated ${text.length - max + 1} chars]`;
}

function cleanText(text: string): string {
  return redactSecrets(sanitizeUnicode(text)).text;
}

/**
 * 从 URI 派生一个安全文件名：保留末段的可读部分，加 URI 哈希短码避免碰撞，
 * 只允许 [a-zA-Z0-9._-]，其余替换为 `_`。
 */
function safeFileName(uri: string): string {
  let base = "";
  try {
    const u = new URL(uri);
    base = path.basename(u.pathname) || u.hostname || "resource";
  } catch {
    base = path.basename(uri) || "resource";
  }
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "resource";
  const hash = createHash("sha256").update(uri).digest("hex").slice(0, 8);
  return `${cleaned}.${hash}`;
}

/** 把 base64 blob 解码并写入 .warpcode/tmp/mcp/，返回 workspace 相对路径。 */
async function writeBlobToTmp(
  workspace: Workspace,
  uri: string,
  blobBase64: string,
): Promise<string> {
  const fileName = safeFileName(uri);
  // resolvePath 做边界检查，保证写不出 workspace；目录固定在 .warpcode/tmp/mcp 下。
  const relative = path.join(".warpcode", "tmp", "mcp", fileName).split(path.sep).join("/");
  const absolute = workspace.resolvePath(relative);
  await mkdir(path.dirname(absolute), { recursive: true });
  const buffer = Buffer.from(blobBase64, "base64");
  await writeFile(absolute, buffer);
  return relative;
}

export type NormalizeResourceOptions = {
  serverLabel: string;
  uri: string;
  workspace: Workspace;
};

/**
 * 把 resources/read 结果归一化为 ToolResult。
 *
 * 多个 contents 条目逐一处理后用空行拼接。文本内联；二进制落盘并报告路径与字节数。
 */
export async function normalizeReadResourceResult(
  result: McpReadResourceResult,
  options: NormalizeResourceOptions,
): Promise<ToolResult> {
  const contents = Array.isArray(result.contents) ? result.contents : [];
  if (contents.length === 0) {
    return { content: wrapUntrustedMcp("[resource returned no content]", options.serverLabel) };
  }

  const parts: string[] = [];
  for (const item of contents) {
    const itemUri = sanitizeUnicode(item.uri ?? options.uri);
    const mime = item.mimeType ? sanitizeUnicode(item.mimeType) : undefined;
    const head = `[MCP resource: ${itemUri}${mime ? ` (${mime})` : ""}]`;

    if (typeof item.text === "string" && item.text.length > 0) {
      parts.push(`${head}\n${cleanText(truncate(item.text, MAX_TEXT_CHARS))}`);
    } else if (typeof item.blob === "string" && item.blob.length > 0) {
      // 二进制：落盘后只回路径，不把 base64 灌进上下文。
      const rel = await writeBlobToTmp(options.workspace, itemUri, item.blob);
      const approxBytes = Math.floor((item.blob.length * 3) / 4);
      parts.push(`${head}\n[binary resource ~${approxBytes} bytes saved to ${rel}]`);
    } else {
      parts.push(`${head}\n[empty resource]`);
    }
  }

  return { content: wrapUntrustedMcp(parts.join("\n\n"), options.serverLabel) };
}
