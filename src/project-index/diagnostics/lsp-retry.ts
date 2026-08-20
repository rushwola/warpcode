/**
 * LSP ContentModified (-32801) 退避重试的纯逻辑。
 *
 * 为什么需要它：LSP 的部分请求（definition/references/typeDefinition/workspaceSymbol 等）要求
 * server 在"某个文档版本快照"上计算。当我们编辑文件后立即查询，server 可能还在重新分析，
 * 会返回 JSON-RPC 错误 ContentModified（code -32801），表示"文档变了，请重试"。直接把它
 * 当作普通失败（返回 undefined）会让模型在保存后立刻查定义时偶发扑空。
 *
 * 做法：识别 -32801，按 [500ms, 1s, 2s] 指数退避重试最多 3 次；支持 AbortSignal 中断。
 * 纯逻辑抽到这里便于单测；真正的重试在 LspClient.sendRequest 内部调用，因为那里是唯一能
 * 在"错误被吞成 undefined 之前"看到 error.code 的地方。
 */

/** LSP 协议定义的 ContentModified 错误码。 */
export const CONTENT_MODIFIED = -32801;

/** 退避序列（毫秒）：长度即重试次数。 */
export const BACKOFF_MS = [500, 1000, 2000] as const;

/**
 * 判断一个 catch 到的错误是不是 ContentModified。
 *
 * 兼容两种形状：
 *  - vscode-jsonrpc 的 ResponseError：带数字 `code` 字段；
 *  - 普通 JSON-RPC error 对象：{ code, message }。
 */
export function isContentModified(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" && code === CONTENT_MODIFIED;
}

/** 可被 AbortSignal 打断的 sleep。signal 已 abort 时立即 reject。 */
export function sleepInterruptible(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 在 sendRequest 内部使用的重试包装：遇到 ContentModified 按退避序列重试。
 *
 * @param send 单次发送（返回响应或抛错）。
 * @param signal 外部中断信号。
 * @returns 最后一次成功的结果，或重试用尽后返回 undefined（与 sendRequest 既有吞错语义一致）。
 */
export async function withContentModifiedRetry<T>(
  send: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
    if (signal?.aborted) return undefined;
    try {
      return await send();
    } catch (error) {
      lastError = error;
      if (!isContentModified(error)) {
        return undefined; // 非 ContentModified：保持既有"吞错返回 undefined"语义
      }
      if (attempt < BACKOFF_MS.length) {
        try {
          await sleepInterruptible(BACKOFF_MS[attempt] as number, signal);
        } catch {
          return undefined; // abort 中断退避
        }
      }
    }
  }
  // 重试用尽仍为 ContentModified：debug 日志后返回 undefined。
  if (process.env.WARPCODE_DEBUG === "1") {
    process.stderr.write(`[lsp] ContentModified retry exhausted: ${(lastError as Error)?.message}\n`);
  }
  return undefined;
}
