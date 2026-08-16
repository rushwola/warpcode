/**
 * MCP 协议错误归一化。
 *
 * 把 JSON-RPC error、传输层错误、握手失败统一成 McpError，附带 server id 与
 * 可机读的 kind，供 registry 状态机区分 needs-auth / failed 等分流。
 */
import { WarpcodeError } from "../utils/errors.js";

export type McpErrorKind =
  | "transport" // spawn/网络/帧错误
  | "protocol" // JSON-RPC error / 非法消息
  | "handshake" // initialize 失败/超时
  | "auth" // 401 / OAuth 所需
  | "cancelled" // AbortSignal 中断
  | "server"; // server 返回的业务错误（工具不存在等）

export class McpError extends WarpcodeError {
  constructor(
    message: string,
    readonly kind: McpErrorKind,
    readonly cause?: unknown,
    /**
     * 401/403 响应里的原始 WWW-Authenticate 头（仅 kind=auth 时可能存在）。
     * registry 据此判断 server 是否以 Bearer challenge 隐式声明支持 OAuth，
     * 从而在配置未写 oauth 段时也能触发 PKCE 浏览器授权（spec §9.2.1）。
     */
    readonly authChallenge?: string,
  ) {
    super(message);
    this.name = "McpError";
  }
}

/** 把任意抛出值包成 McpError（已是 McpError 时原样返回）。 */
export function asMcpError(error: unknown, kind: McpErrorKind = "protocol"): McpError {
  if (error instanceof McpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new McpError(message, kind, error);
}
