/**
 * Runtime 层的错误类型。
 *
 * 这些错误表达 runtime 契约的用法错误（而非内核执行错误），
 * 由入口层 / 测试 / 直接调用方捕获，用于区分"用法不对"与"模型/工具失败"。
 */

/**
 * 在已有 turn 未结束时又调用 sendUserMessage 抛出。
 *
 * 这代表调用方的编程错误：正常 UI 路径应走"中断重发"
 * （先 cancelTurn 再 sendUserMessage），而不是直接并发。
 * runtime 不内置自动中断重发，保持 API 显式可读（见 design v0.19 §5.3）。
 *
 * 注意：closed runtime 的 sendUserMessage 仍抛普通 Error（"Runtime is closed"），
 * 与本错误语义不同：前者是"实例已不可用"，后者是"实例可用但当前忙"。
 */
export class RuntimeBusyError extends Error {
  constructor(message = "A turn is already running. Call cancelTurn() first or await the current turn before sending a new message.") {
    super(message);
    this.name = "RuntimeBusyError";
  }
}
