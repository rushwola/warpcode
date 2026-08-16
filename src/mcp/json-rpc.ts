/**
 * 最小 JSON-RPC 2.0 类型（MCP 线路协议）。
 *
 * 故意不引入 @modelcontextprotocol/sdk：项目原则要求 harness 核心显式实现，
 * 协议本身只是 newline-delimited JSON over stdio 或 HTTP+SSE，类型足够简单。
 */

/** JSON-RPC 请求 id（字符串或整数）。 */
export type RequestId = string | number;

/** 带 id 的请求（期待响应）。 */
export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: RequestId;
  method: string;
  params?: unknown;
};

/** 无 id 的通知（ fire-and-forget，不期待响应）。 */
export type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
};

/** 成功响应。 */
export type JsonRpcSuccess = {
  jsonrpc: "2.0";
  id: RequestId;
  result: unknown;
};

/** JSON-RPC 错误对象。 */
export type JsonRpcError = {
  jsonrpc: "2.0";
  id: RequestId | null;
  error: { code: number; message: string; data?: unknown };
};

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

/** 线路上任意一条 JSON-RPC 消息。 */
export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

export function isRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return "method" in msg && "id" in msg;
}

export function isNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return "method" in msg && !("id" in msg);
}

export function isResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return "result" in msg || "error" in msg;
}

export function isSuccess(msg: JsonRpcResponse): msg is JsonRpcSuccess {
  return "result" in msg;
}
