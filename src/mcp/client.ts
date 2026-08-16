/**
 * McpClient：到单个 MCP server 的 JSON-RPC 会话状态机（spec §6.2）。
 *
 * 职责：
 * - 请求多路复用：自增 id + pending Map 配对响应；
 * - initialize 握手：发 initialize（声明 client capabilities）→ 等结果 → 发
 *   notifications/initialized，缓存 server capabilities / instructions；
 * - 通知分发：notifications/progress 按 progressToken 路由到对应请求的 onProgress；
 *   tools/list_changed、resources/list_changed 回调给 registry；
 * - 反向请求：server 发来的 roots/list、elicitation/create 分发到注入的处理器，
 *   并把处理器返回值作为 JSON-RPC 响应回送；
 * - 高层方法 listTools/callTool/listResources/readResource，供 McpConnection 使用。
 *
 * 本类只关心协议；连接的建立/重连、工具注册、信任、状态广播由 registry 负责。
 */
import {
  isNotification,
  isRequest,
  isResponse,
  isSuccess,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type RequestId,
} from "./json-rpc.js";
import type {
  McpCallToolResult,
  McpContentBlock,
  McpInitializeResult,
  McpReadResourceResult,
  McpResourceDescriptor,
  McpReverseHandlers,
  McpServerCapabilities,
  McpToolDescriptor,
} from "./types.js";
import type { Transport } from "./transport/types.js";
import { McpError } from "./errors.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

type PendingRequest = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onProgress?: (data: unknown) => void;
  /** 本请求使用的 progressToken（如有），用于路由 progress 通知。 */
  progressToken?: string | number;
};

export type McpClientOptions = {
  clientInfo?: { name: string; version: string };
  requestTimeoutMs?: number;
};

export type McpClientNotificationHandlers = {
  toolsListChanged?: () => void;
  resourcesListChanged?: () => void;
  onLogMessage?: (level: string, data: unknown) => void;
};

export class McpClient {
  private nextId = 1;
  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly progressByToken = new Map<string | number, PendingRequest>();
  private reverseHandlers: McpReverseHandlers = {};
  private notificationHandlers: McpClientNotificationHandlers = {};
  private initializeResult: McpInitializeResult | null = null;
  private closed = false;
  private startPromise: Promise<McpInitializeResult> | null = null;

  constructor(
    private readonly transport: Transport,
    private readonly options: McpClientOptions = {},
  ) {}

  /**
   * 启动 transport 并完成 initialize 握手。
   * 返回握手结果；调用方据此判断 capabilities 并做 tools/list。
   */
  async start(signal?: AbortSignal): Promise<McpInitializeResult> {
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.doStart(signal);
    return this.startPromise;
  }

  private async doStart(signal?: AbortSignal): Promise<McpInitializeResult> {
    this.transport.on({
      onMessage: (m) => this.handleMessage(m),
      onClose: (reason) => this.handleTransportClose(reason),
      onError: () => {
        // 传输错误已在 close 时收敛为状态；这里不单独 reject 所有 pending，
        // 让各请求的超时/close 处理统一裁决，避免重复报错。
      },
    });

    await this.transport.start(signal);

    const result = await this.request<McpInitializeResult>(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        clientInfo: this.options.clientInfo ?? { name: "warpcode", version: "0.0.0" },
        capabilities: {
          tools: {},
          resources: {},
          roots: {},
          elicitation: {},
        },
      },
      signal,
    );

    this.initializeResult = result;
    // 握手第二阶段：notification，无响应。
    await this.notify("notifications/initialized", {});
    return result;
  }

  get capabilities(): McpServerCapabilities {
    return this.initializeResult?.capabilities ?? {};
  }

  get instructions(): string | undefined {
    return this.initializeResult?.instructions;
  }

  setReverseHandlers(handlers: McpReverseHandlers): void {
    this.reverseHandlers = handlers;
  }

  setNotificationHandlers(handlers: McpClientNotificationHandlers): void {
    this.notificationHandlers = handlers;
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    const result = await this.request<{ tools: McpToolDescriptor[] }>("tools/list", {}, signal);
    return result.tools ?? [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    onProgress?: (data: unknown) => void,
  ): Promise<McpCallToolResult> {
    const params: Record<string, unknown> = { name, arguments: args ?? {} };
    // 进度令牌：仅当调用方关心进度时生成，server 通过 notifications/progress 回推。
    if (onProgress) {
      const token = `prog-${this.nextId++}`;
      params._meta = { progressToken: token };
    }
    const result = await this.request<McpCallToolResult>("tools/call", params, signal, onProgress);
    return normalizeCallResult(result);
  }

  async listResources(signal?: AbortSignal): Promise<McpResourceDescriptor[]> {
    const result = await this.request<{ resources: McpResourceDescriptor[] }>("resources/list", {}, signal);
    return result.resources ?? [];
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<McpReadResourceResult> {
    return this.request<McpReadResourceResult>("resources/read", { uri }, signal);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // 先拒绝所有未决请求，再关 transport，避免 hang。
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new McpError("MCP connection closed", "transport"));
      this.pending.delete(id);
    }
    this.progressByToken.clear();
    await this.transport.close();
  }

  // ── 线路层 ──────────────────────────────────────────────────────────────

  private async request<T>(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    onProgress?: (data: unknown) => void,
  ): Promise<T> {
    if (this.closed) throw new McpError("MCP client is closed", "transport");

    const id = this.nextId++;
    const req: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError(`MCP request "${method}" timed out`, "protocol"));
      }, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);

      const pending: PendingRequest = {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        onProgress,
      };
      this.pending.set(id, pending);

      if (onProgress && params && typeof params === "object" && "_meta" in params) {
        const token = (params._meta as { progressToken?: string | number }).progressToken;
        if (token !== undefined) {
          pending.progressToken = token;
          this.progressByToken.set(token, pending);
        }
      }

      const onAbort = () => {
        if (this.pending.get(id) !== pending) return;
        clearTimeout(timer);
        this.pending.delete(id);
        if (pending.progressToken !== undefined) this.progressByToken.delete(pending.progressToken);
        // 尽力通知 server 取消（不 await，马上 locally reject）。
        void this.notify("notifications/cancelled", { requestId: id, reason: "client aborted" }).catch(() => {});
        reject(new McpError(`MCP request "${method}" cancelled`, "cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.transport.send(req).catch((error) => {
        if (this.pending.get(id) !== pending) return;
        clearTimeout(timer);
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        // 传输层已经归一化为 McpError 的（如 HttpTransport 抛的 401 kind="auth"，
        // 带 authChallenge）原样透传——否则上层 registry 无法据 kind=auth 转 needs-auth、
        // 据 authChallenge 做隐式 OAuth 发现，会被错误地当成 "transport" 失败。
        if (error instanceof McpError) {
          reject(error);
        } else {
          reject(new McpError(`Failed to send MCP request: ${(error as Error).message}`, "transport", error));
        }
      });
    });
  }

  private async notify(method: string, params: unknown): Promise<void> {
    if (this.closed) return;
    await this.transport.send({ jsonrpc: "2.0", method, params });
  }

  private handleMessage(message: JsonRpcMessage): void {
    if (isResponse(message)) {
      this.handleResponse(message);
    } else if (isNotification(message)) {
      this.handleNotification(message);
    } else if (isRequest(message)) {
      // server → client 的反向请求（roots/list、elicitation/create）。
      void this.handleReverseRequest(message);
    }
  }

  private handleResponse(message: JsonRpcResponse): void {
    // id 为 null 的响应（解析错误等）无法匹配 pending，忽略。
    if (message.id === null) return;
    const pending = this.pending.get(message.id);
    if (!pending) return; // 超时后到达的迟到响应，忽略。
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (pending.progressToken !== undefined) this.progressByToken.delete(pending.progressToken);

    if (isSuccess(message)) {
      pending.resolve(message.result);
    } else {
      pending.reject(new McpError(
        message.error.message,
        "server",
        message.error,
      ));
    }
  }

  private handleNotification(message: { method: string; params?: unknown }): void {
    if (message.method === "notifications/progress") {
      const params = message.params as { progressToken?: string | number } | undefined;
      const token = params?.progressToken;
      if (token !== undefined) {
        this.progressByToken.get(token)?.onProgress?.(params);
      }
      return;
    }
    if (message.method === "notifications/tools/list_changed") {
      this.notificationHandlers.toolsListChanged?.();
      return;
    }
    if (message.method === "notifications/resources/list_changed") {
      this.notificationHandlers.resourcesListChanged?.();
      return;
    }
    if (message.method === "notifications/message" || message.method === "logging/message") {
      const params = message.params as { level?: string; data?: unknown } | undefined;
      this.notificationHandlers.onLogMessage?.(params?.level ?? "info", params?.data);
    }
  }

  /**
   * 处理 server → client 反向请求。匹配到处理器则 await 结果并回送成功响应；
   * 未注册处理器回送 method-not-found，让 server 知道该能力不可用。
   */
  private async handleReverseRequest(message: JsonRpcRequest): Promise<void> {
    // 反向请求必须带非空 id；否则无法回响应，直接忽略。
    if (message.id === null) return;
    const id = message.id;
    try {
      let result: unknown;
      if (message.method === "roots/list") {
        if (!this.reverseHandlers.rootsList) throw new McpError("roots not supported", "server");
        result = await this.reverseHandlers.rootsList();
      } else if (message.method === "elicitation/create") {
        if (!this.reverseHandlers.elicitationCreate) throw new McpError("elicitation not supported", "server");
        result = await this.reverseHandlers.elicitationCreate(message.params);
      } else {
        throw new McpError(`Method not found: ${message.method}`, "server");
      }
      await this.transport.send({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      const mcpError = error instanceof McpError ? error : new McpError((error as Error).message, "server", error);
      await this.transport.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: mcpError.message },
      }).catch(() => {});
    }
  }

  private handleTransportClose(_reason: { reason: string }): void {
    if (this.closed) return;
    // 连接意外断开：把所有未决请求收敛为 transport 错误，后续由 registry 决定重连。
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new McpError("MCP connection closed unexpectedly", "transport"));
      this.pending.delete(id);
    }
    this.progressByToken.clear();
    this.closed = true;
  }
}

/** 把 server 返回的 tools/call 结果规整为内部结构（基本透传，做字段兜底）。 */
function normalizeCallResult(raw: McpCallToolResult): McpCallToolResult {
  const content = Array.isArray(raw.content) ? raw.content.map(normalizeBlock) : [];
  return { content, ...(raw.isError ? { isError: true } : {}) };
}

function normalizeBlock(block: McpContentBlock): McpContentBlock {
  if (!block || typeof block !== "object") {
    return { type: "text", text: String(block) };
  }
  return block;
}
