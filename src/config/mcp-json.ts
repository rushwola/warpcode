/**
 * `.mcp.json` 读取与标准化。
 *
 * `.mcp.json` 是 MCP 生态事实标准配置（VS Code/Cursor/Zed/Claude Code 共读）。
 * Warpcode 只读不写——它是多工具共享文件，不应由 Warpcode 改动格式
 * （spec §4.1）。Warpcode 专属 server 写进 warpcode.jsonc 的 mcp.servers。
 *
 * 标准格式（`type` 隐式推断：有 command 即 stdio，有 url 即 http）：
 * ```json
 * {
 *   "mcpServers": {
 *     "github": { "command": "npx", "args": ["-y", "..."], "env": { "GITHUB_TOKEN": "${env:GITHUB_TOKEN}" } },
 *     "linear": { "url": "https://...", "headers": { "Authorization": "Bearer ${env:LINEAR_TOKEN}" } }
 *   }
 * }
 * ```
 *
 * 非法格式只 warn 不抛：恶意/损坏的 .mcp.json 不应让 Warpcode 崩溃，
 * 信任审批是第二道防线（未信任的项目级 server 不会连接，spec §5）。
 */
import { existsSync, readFileSync } from "node:fs";

import type { McpServerConfig } from "./types.js";

export type McpJsonLoadResult = {
  /** 标准化后的 server 定义（source = "mcp-json"，transport 已显式化）。 */
  servers: Record<string, McpServerConfig>;
  /** 解析过程中的非致命问题（格式错误、字段非法等）。 */
  warnings: string[];
};

/**
 * 读取并解析项目根的 `.mcp.json`；不存在返回空。
 *
 * @param workspaceRoot 工作区根目录
 */
export function loadMcpJson(workspaceRoot: string): McpJsonLoadResult {
  return loadMcpJsonFromPath(`${workspaceRoot}/.mcp.json`);
}

/** 从指定路径加载（测试可注入）。 */
export function loadMcpJsonFromPath(filePath: string): McpJsonLoadResult {
  if (!existsSync(filePath)) return { servers: {}, warnings: [] };

  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    return { servers: {}, warnings: [`Failed to read .mcp.json: ${(error as Error).message}`] };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { servers: {}, warnings: [`.mcp.json is not valid JSON: ${(error as Error).message}`] };
  }

  return parseMcpJson(raw);
}

/** 把已解析的 .mcp.json 对象标准化为内部 McpServerConfig map。 */
export function parseMcpJson(raw: unknown): McpJsonLoadResult {
  const warnings: string[] = [];
  const servers: Record<string, McpServerConfig> = {};

  if (!isRecord(raw)) {
    warnings.push(".mcp.json: expected a JSON object");
    return { servers, warnings };
  }

  // 标准 key 是 mcpServers；兼容少数工具用的 servers。
  const rawServers = raw.mcpServers ?? raw.servers;
  if (rawServers === undefined) {
    // 空文件（没声明任何 server）是合法的，不算 warning。
    return { servers, warnings };
  }
  if (!isRecord(rawServers)) {
    warnings.push(".mcp.json: \"mcpServers\" must be an object");
    return { servers, warnings };
  }

  for (const [id, entry] of Object.entries(rawServers)) {
    const path = `mcpServers.${id}`;
    if (!isRecord(entry)) {
      warnings.push(`.mcp.json: ${path} must be an object`);
      continue;
    }

    const hasCommand = typeof entry.command === "string" && entry.command.trim() !== "";
    const hasUrl = typeof entry.url === "string" && entry.url.trim() !== "";

    if (hasCommand === hasUrl) {
      warnings.push(
        `.mcp.json: ${path} must declare exactly one of "command" (stdio) or "url" (http)`,
      );
      continue;
    }

    if (hasCommand) {
      const args = readStringArray(entry.args, `${path}.args`, warnings);
      const env = readStringMap(entry.env, `${path}.env`, warnings);
      const cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
      servers[id] = {
        transport: "stdio",
        command: entry.command as string,
        ...(args ? { args } : {}),
        ...(env ? { env } : {}),
        ...(cwd ? { cwd } : {}),
        // .mcp.json 没有 enabled 字段，默认启用（仍需信任审批）。
      };
    } else {
      const headers = readStringMap(entry.headers, `${path}.headers`, warnings);
      servers[id] = {
        transport: "http",
        url: entry.url as string,
        ...(headers ? { headers } : {}),
      };
    }
  }

  return { servers, warnings };
}

function readStringArray(value: unknown, path: string, warnings: string[]): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    warnings.push(`.mcp.json: ${path} must be an array of strings`);
    return undefined;
  }
  return value as string[];
}

function readStringMap(
  value: unknown,
  path: string,
  warnings: string[],
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.values(value).some((v) => typeof v !== "string")) {
    warnings.push(`.mcp.json: ${path} must be an object of string values`);
    return undefined;
  }
  return value as Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
