/**
 * MCP 内核领域类型（spec §6.1）。
 *
 * 这些类型描述"一个已连接的 MCP server 是什么样"以及它暴露的工具/资源描述符，
 * 供 registry / discovery / projection / prompt 层共享。它们与线路协议
 * （json-rpc.ts 的原始消息）刻意分开：线路类型是未消毒的外部数据，这里是
 * 经清洗、归类后的内部形态。
 */
import type { ResolvedMcpServerConfig } from "../config/types.js";

/** server 生命周期状态（spec §6.5）。connected 是唯一可用状态。 */
export type McpServerStatus =
  | "pending" // 已登记，尚未决定是否连接（启动初始态）
  | "connecting" // 握手中
  | "connected" // ✅ 握手完成、工具已注册、可被模型调用
  | "failed" // spawn/网络/握手失败
  | "needs-auth" // HTTP 401 / token 缺失，需走 OAuth
  | "disabled" // 用户手动关（reason 区分 manual/denied）
  | "denied" // 信任卡片拒过
  | "untrusted"; // 待审批

/** MCP tool annotations（MCP 2025-03 规范），驱动权限与展示。 */
export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  title?: string;
};

/**
 * 一个 MCP 工具的内部描述符（已清洗）。
 * 是 tools/list 结果经 discovery 层处理后的形态，projection 据此造 ToolDefinition。
 */
export type McpToolDescriptor = {
  name: string;
  description?: string;
  /** 原始 JSON Schema，直接投影给 LLM。 */
  inputSchema: unknown;
  annotations?: McpToolAnnotations;
  /** 跳过 deferred，始终全量导出 schema。来自 _meta.warpcode/alwaysLoad。 */
  alwaysLoad?: boolean;
  /** 加入 ToolSearch 索引的额外提示词（来自 _meta.warpcode/searchHint）。 */
  searchHint?: string;
};

/** MCP resource 描述符（resources/list 结果）。 */
export type McpResourceDescriptor = {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
};

/** initialize 握手结果里我们关心的子集。 */
export type McpInitializeResult = {
  serverInfo: { name: string; version: string };
  capabilities: McpServerCapabilities;
  instructions?: string;
};

/** server 声明的能力（只列 Warpcode 消费的字段）。 */
export type McpServerCapabilities = {
  tools?: { listChanged?: boolean };
  resources?: { listChanged?: boolean; subscribe?: boolean };
  prompts?: unknown;
  logging?: unknown;
};

/**
 * 反向请求处理器：server 向 client 发起请求时的回调集合。
 * McpClient 把 roots/list、elicitation/create 分发到这里注册的处理器。
 */
export type McpReverseHandlers = {
  rootsList?: (signal?: AbortSignal) => Promise<unknown>;
  elicitationCreate?: (params: unknown, signal?: AbortSignal) => Promise<unknown>;
};

/** server 句柄：registry 持有的每个 server 的运行时记录。 */
export type McpServerHandle = {
  /** 配置里的原始 id（也是信任表/状态文件的 key）。 */
  id: string;
  /** 规范化后的工具前缀名（[a-zA-Z0-9_-]，冲突加后缀）。 */
  normalizedName: string;
  config: ResolvedMcpServerConfig;
  status: McpServerStatus;
  /** 仅 connected 时存在。 */
  connection?: McpConnection;
  /** disabled/denied 的原因。 */
  reason?: "manual" | "denied";
  /** 人类可读的失败信息（failed/needs-auth）。 */
  error?: string;
};

/** 一个已建立的连接的可调用接口。 */
export type McpConnection = {
  initializeResult: McpInitializeResult;
  listTools(signal?: AbortSignal): Promise<McpToolDescriptor[]>;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, onProgress?: (data: unknown) => void): Promise<McpCallToolResult>;
  listResources(signal?: AbortSignal): Promise<McpResourceDescriptor[]>;
  readResource(uri: string, signal?: AbortSignal): Promise<McpReadResourceResult>;
  close(): Promise<void>;
};

/**
 * 投影工具回调到注册表的窄接口（projection 层只需要"按 server+tool 发起调用"，
 * 不直接依赖 McpRegistry 具体类型，避免 projection ↔ registry 循环 import）。
 */
export type McpToolCaller = {
  callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<import("../tools/types.js").ToolResult>;
};

/** tools/call 的原始归一化结果（text/image/resource blocks 仍保留，redaction 在投影层做）。 */
export type McpCallToolResult = {
  content: McpContentBlock[];
  isError?: boolean;
};

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string } // base64
  | { type: "resource"; resource: { uri: string; mimeType?: string; text?: string; blob?: string } };

export type McpReadResourceResult = {
  contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }>;
};
