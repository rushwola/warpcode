/**
 * MCP 传输层抽象。
 *
 * 一个 Transport 表示到单个 server 的一条字节通道：负责把 JSON-RPC 消息发出去、
 * 把收到的消息回调上来、并报告关闭/错误。stdio（子进程）和 HTTP（streamable）
 * 各自实现本接口；McpClient 只依赖它，不关心底层是进程还是网络。
 */
import type { JsonRpcMessage } from "../json-rpc.js";

export type TransportCloseReason = {
  /** 退出码（stdio）或 HTTP 状态码；异常关闭时可能为 undefined。 */
  code?: number;
  /** 人类可读原因。 */
  reason: string;
  /** stderr ring buffer 尾部（仅 stdio，用于诊断，不回灌模型）。 */
  stderrTail?: string;
};

export type TransportEvents = {
  onMessage(message: JsonRpcMessage): void;
  onClose(reason: TransportCloseReason): void;
  onError(error: Error): void;
};

export interface Transport {
  /** 启动底层通道（spawn / 建连）；解析后即可 send。 */
  start(signal?: AbortSignal): Promise<void>;
  /** 发送一条 JSON-RPC 消息（实现负责序列化/帧化）。 */
  send(message: JsonRpcMessage): Promise<void>;
  /** 注册消息/关闭/错误回调。 */
  on(events: TransportEvents): void;
  /** 关闭通道（stdio 走 SIGTERM→SIGKILL；http abort fetch）。 */
  close(): Promise<void>;
}
