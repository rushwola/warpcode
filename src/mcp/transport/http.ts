/**
 * Streamable HTTP MCP transport（spec §6.4）。
 *
 * 协议要点：
 * - 客户端 POST JSON-RPC，带 `Accept: application/json, text/event-stream`；
 * - 服务端可回单个 `application/json`（简单请求/响应），或 `text/event-stream`
 *   （SSE：响应与 server-initiated 消息都以 `event: message\ndata: <json>` 帧到达）；
 * - 服务端通过 `Mcp-Session-Id` 响应头分配会话 id，客户端后续请求必须回带；
 * - 5xx 重试一次（指数退避）；401 由上层判为 needs-auth，不在本层处理；
 * - AbortSignal 直接 abort 进行中的 fetch。
 *
 * server-initiated 反向请求（roots/list、elicitation/create）在有待处理 POST 时
 * 经 SSE 帧到达并分发；空闲时的服务端推送需要单独 GET SSE 流，v1.0 不主动维持
 * （这两类反向请求几乎都发生在客户端有调用在飞时）。
 */
import { WarpcodeError } from "../../utils/errors.js";
import { McpError } from "../errors.js";
import type { JsonRpcMessage } from "../json-rpc.js";
import type { Transport, TransportCloseReason, TransportEvents } from "./types.js";

export type HttpTransportOptions = {
  url: string;
  /** 连接期固定的 HTTP 头（已完成 {env:} 插值）。 */
  headers?: Record<string, string>;
  /** 单次 fetch 超时；超时按 5xx 同样重试一次。 */
  requestTimeoutMs?: number;
  /** 自定义 fetch（测试注入）；缺省全局 fetch。 */
  fetchImpl?: typeof fetch;
};

const SSE_MESSAGE_EVENT = "message";

export class HttpTransport implements Transport {
  private events: TransportEvents | null = null;
  private sessionId: string | null = null;
  private closed = false;
  private inFlight: Set<AbortController> = new Set();
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpTransportOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (!this.fetchImpl) {
      throw new WarpcodeError("HTTP MCP transport requires a global fetch implementation (Node 18+).");
    }
  }

  async start(_signal?: AbortSignal): Promise<void> {
    // HTTP 无长连接可建；真正的握手由 McpClient 的 initialize POST 触发。
  }

  on(events: TransportEvents): void {
    this.events = events;
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (this.closed) throw new WarpcodeError("Cannot send: HTTP transport is closed.");

    const body = JSON.stringify(message);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.options.headers ?? {}),
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
    };

    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      this.inFlight.add(controller);
      const timeout = setTimeout(() => controller.abort(), this.options.requestTimeoutMs ?? 30_000);
      try {
        const response = await this.fetchImpl(this.options.url, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });

        // 捕获会话 id（initialize 响应通常带它）。
        const newSession = response.headers.get("Mcp-Session-Id");
        if (newSession) this.sessionId = newSession;

        if (response.status >= 500 && attempt === 0) {
          // 5xx：等一个退避后重试一次。
          lastError = new WarpcodeError(`MCP HTTP ${response.status} ${response.statusText}`);
          await delay(250 * 2 ** attempt);
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          // 401/403 归一化为 McpError(kind=auth)，registry 据此转 needs-auth / 触发 OAuth。
          // WWW-Authenticate 头是 server 隐式声明 OAuth 能力的关键：标准远程 MCP
          // （Linear/Notion/GitHub 等）通常不在配置里写 oauth 段，而是在未授权时回
          // `WWW-Authenticate: Bearer resource_metadata="...", resource="..."`（RFC 9728）。
          // 我们把原始 challenge 挂在 error 上，registry 据此决定是否拉起 PKCE 浏览器授权。
          const challenge = response.headers.get("WWW-Authenticate") ?? undefined;
          const detail = await response.text().catch(() => "");
          throw new McpError(
            `MCP HTTP ${response.status}: authentication required${detail ? ` (${detail.slice(0, 200)})` : ""}`,
            "auth",
            undefined,
            challenge,
          );
        }
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new WarpcodeError(`MCP HTTP ${response.status}: ${text.slice(0, 500)}`);
        }

        await this.consumeResponseBody(response);
        return;
      } catch (error) {
        lastError = error;
        // 401/403/非 5xx 错误不重试，直接抛。
        if (error instanceof WarpcodeError) throw error;
        if (attempt === 0 && isRetriableNetworkError(error)) {
          await delay(250);
          continue;
        }
        throw error instanceof Error ? error : new WarpcodeError(String(error));
      } finally {
        clearTimeout(timeout);
        this.inFlight.delete(controller);
      }
    }

    throw lastError instanceof Error ? lastError : new WarpcodeError(String(lastError));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // abort 所有在飞请求，让它们的 promise 收敛。
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
    const reason: TransportCloseReason = { reason: "client closed" };
    this.events?.onClose(reason);
  }

  /** 根据 Content-Type 消费响应体：JSON 单消息直接分发，SSE 逐帧解析。 */
  private async consumeResponseBody(response: Response): Promise<void> {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      await this.consumeSse(response.body);
      return;
    }
    // 默认按单个 JSON 响应处理。
    const text = await response.text();
    if (!text.trim()) return; // 空响应（通知的 ACK）
    const message = JSON.parse(text) as JsonRpcMessage;
    this.events?.onMessage(message);
  }

  /**
   * 解析 SSE 流。事件格式：
   *   event: message\n
   *   data: {"jsonrpc":"2.0",...}\n
   *   \n
   * 一个 POST 的 SSE 响应可能带多个帧（自己的响应 + server-initiated 消息），
   * 全部解析后逐条分发；不依赖请求 id 过滤，让 McpClient 统一路由。
   */
  private async consumeSse(stream: ReadableStream<Uint8Array> | null): Promise<void> {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // SSE 规范允许行尾是 CRLF / LF / CR（很多真实 server，如 DeepWiki，用 \r\n）。
        // 统一归一化成 \n，否则按 "\n\n" 切事件边界会漏掉 "\r\n\r\n" 结尾的帧
        // （症状：initialize 响应永远不被解析，请求超时）。
        buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

        // 按空行（事件边界）切分；归一化后 SSE 事件以 \n\n 结束。
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const rawEvent = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = parseSseEventData(rawEvent);
          if (data) this.dispatchSseData(data);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private dispatchSseData(data: string): void {
    try {
      const message = JSON.parse(data) as JsonRpcMessage;
      this.events?.onMessage(message);
    } catch {
      // 坏帧忽略，继续读后续事件。
    }
  }
}

/** 从一段 SSE 事件文本里提取 `event: message`（或缺省 event）的 data 行拼接。 */
function parseSseEventData(rawEvent: string): string | null {
  let eventType = "message";
  const dataLines: string[] = [];
  for (const line of rawEvent.split("\n")) {
    if (line.startsWith("event:")) {
      eventType = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (eventType !== SSE_MESSAGE_EVENT) return null;
  return dataLines.join("\n");
}

function isRetriableNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // fetch 在连接重置/超时 abort 时抛 TypeError 或 AbortError；超时 abort 是我们
  // 自己触发的，可重试一次。外部主动 abort 不在此路径（调用方用自己的 signal）。
  return error.name === "TypeError" || error.name === "AbortError";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
