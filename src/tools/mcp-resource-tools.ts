/**
 * MCP Resources 元工具（spec §10）。
 *
 * 两个内置工具让模型访问 MCP server 暴露的 Resources：
 * - `mcp_list_resources`：列出某 server（或全部已连接 server）的 resource 清单；
 * - `mcp_read_resource`：按 URI 读取一个 resource，文本内联、二进制落盘到 .warpcode/tmp/。
 *
 * 与 tool_search 一样是**常驻内置工具**（非 deferred）：它们是访问 resource 的入口，
 * 若也延迟加载，模型得先 tool_search 到 mcp_list_resources 才能列资源，多一次无谓往返。
 * 两个 schema 都很小，常驻成本可忽略。具体的连接/缓存由后端（McpRegistry, Step 11）经
 * 窄接口提供，本模块不感知连接生命周期，保持可测试。
 *
 * 安全：所有 server 返回文本都在 normalize 层清洗+脱敏+包 untrusted 边界；二进制只落盘
 * 到 workspace 内固定目录，文件名由 URI 哈希派生，不回灌 base64。
 */
import { normalizeReadResourceResult } from "../mcp/call/resource.js";
import { sanitizeUnicode } from "../mcp/redaction.js";
import type {
  McpReadResourceResult,
  McpResourceDescriptor,
} from "../mcp/types.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

/** resource 元工具需要的后端能力（McpRegistry 实现，Step 11）。 */
export interface McpResourceToolBackend {
  /** 列出可提供 resources 的已连接 server（id 给模型在 read 时回填）。 */
  listResourceServers(): Array<{ id: string; normalizedName: string }>;
  /** 列某 server 的 resources（经 catalog 缓存）；不传 serverId 则聚合所有。 */
  listServerResources(
    serverId: string | undefined,
    signal?: AbortSignal,
  ): Promise<Array<{ serverId: string; resources: McpResourceDescriptor[] }>>;
  /** 读某 server 的某个 resource。 */
  readServerResource(
    serverId: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<McpReadResourceResult>;
}

const listResourcesSchema = {
  type: "object",
  properties: {
    server: {
      type: "string",
      description:
        "Optional server id to list resources from. If omitted, resources from all connected servers are listed.",
    },
  },
  additionalProperties: false,
} as const;

const readResourceSchema = {
  type: "object",
  properties: {
    server: {
      type: "string",
      description: "The server id owning the resource (from mcp_list_resources).",
    },
    uri: {
      type: "string",
      description: "The resource URI to read.",
    },
  },
  required: ["server", "uri"],
  additionalProperties: false,
} as const;

/** 把一组 resource 描述符渲染成 markdown 清单。 */
function renderResourceList(
  groups: Array<{ serverId: string; resources: McpResourceDescriptor[] }>,
): string {
  const nonEmpty = groups.filter((g) => g.resources.length > 0);
  if (nonEmpty.length === 0) {
    return "No resources available from any connected server.";
  }
  const sections: string[] = [];
  for (const group of nonEmpty) {
    const lines = group.resources.map((r) => {
      const desc = r.description ? ` — ${sanitizeUnicode(r.description.replace(/\s+/g, " ").trim())}` : "";
      const mime = r.mimeType ? ` [${sanitizeUnicode(r.mimeType)}]` : "";
      return `- ${sanitizeUnicode(r.uri)} (${sanitizeUnicode(r.name)})${mime}${desc}`;
    });
    sections.push(`## ${sanitizeUnicode(group.serverId)}\n${lines.join("\n")}`);
  }
  return sections.join("\n\n");
}

/**
 * 构造两个 resource 元工具。返回数组顺序：[list, read]，bootstrap 统一注册。
 */
export function createMcpResourceTools(backend: McpResourceToolBackend): ToolDefinition[] {
  const listTool: ToolDefinition = {
    name: "mcp_list_resources",
    description:
      "List resources (files, documents, data) exposed by connected MCP servers. " +
      "Optionally pass a server id to scope the listing.",
    inputSchema: listResourcesSchema as unknown as JsonSchema,
    // 列资源是只读操作（不改外部世界），但它列出的是外部数据，仍走权限门以便审计。
    isReadOnly: true,
    isConcurrencySafe: true,
    async run(input, context): Promise<ToolResult> {
      const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const server = typeof raw.server === "string" && raw.server.trim() ? raw.server.trim() : undefined;

      // 如果指定了一个不存在的 server，给出明确提示而不是静默返回空。
      if (server) {
        const known = backend.listResourceServers().some((s) => s.id === server);
        if (!known) {
          return {
            content: `Error: server "${server}" is not connected or does not provide resources.`,
            isError: true,
          };
        }
      }

      const groups = await backend.listServerResources(server, context.signal);
      return { content: renderResourceList(groups) };
    },
  };

  const readTool: ToolDefinition = {
    name: "mcp_read_resource",
    description:
      "Read a resource from a connected MCP server by its URI. Text content is returned inline; " +
      "binary content is saved under .warpcode/tmp/mcp/ and its path is returned.",
    inputSchema: readResourceSchema as unknown as JsonSchema,
    isReadOnly: true,
    isConcurrencySafe: false,
    async run(input, context): Promise<ToolResult> {
      const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const server = typeof raw.server === "string" ? raw.server.trim() : "";
      const uri = typeof raw.uri === "string" ? raw.uri.trim() : "";
      if (!server || !uri) {
        return { content: "Error: both 'server' and 'uri' are required.", isError: true };
      }

      const known = backend.listResourceServers().some((s) => s.id === server);
      if (!known) {
        return {
          content: `Error: server "${server}" is not connected or does not provide resources.`,
          isError: true,
        };
      }

      const result = await backend.readServerResource(server, uri, context.signal);
      return normalizeReadResourceResult(result, {
        serverLabel: server,
        uri,
        workspace: context.workspace,
      });
    },
  };

  return [listTool, readTool];
}
