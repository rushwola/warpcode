/**
 * AgentLoom 统一错误类型。
 *
 * 所有会暴露给用户的错误都应使用这个类（或它的子类），而不是裸 Error。
 * - message：一句话说明"发生了什么"
 * - hint：可选的"怎么办"修复建议；CLI/TUI 渲染层用暗色/黄色单独一行展示
 * - cause：原始错误（可选），用于调试链路；默认不打印给终端用户
 */
export class AgentLoomError extends Error {
  /** 修复建议；存在时渲染层在 message 下方追加一行。 */
  readonly hint?: string;

  constructor(message: string, options?: { hint?: string; cause?: unknown }) {
    super(message, { cause: options?.cause as Error | undefined });
    this.name = "AgentLoomError";
    this.hint = options?.hint;
  }
}
