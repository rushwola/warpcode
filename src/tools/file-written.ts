/**
 * 文件写入钩子的共享调用逻辑（edit_file / write_file 复用）。
 *
 * v1.1 用于在编辑落盘后触发 LSP 诊断注入。诊断是编辑的副作用，任何失败都不能
 * 反过来让编辑本身失败，因此这里统一 try/catch 并在 debug 下记录。
 */
import type { FileWrittenHandler, ToolContext } from "./types.js";

/**
 * 调用 onFileWritten 钩子，返回要追加到工具结果的文本。
 *
 * - 未注入钩子时直接返回 undefined（LSP 关闭路径零开销）；
 * - 钩子抛错时吞掉并返回 undefined；
 * - 不主动查 signal：钩子内部应自行尊重 ctx.signal（诊断等待有自己的超时兜底）。
 */
export async function invokeOnFileWritten(
  onFileWritten: FileWrittenHandler | undefined,
  absPath: string,
  content: string,
  context: ToolContext,
): Promise<string | undefined> {
  if (!onFileWritten) return undefined;
  try {
    return await onFileWritten({ path: absPath, content }, context);
  } catch (error) {
    if (process.env.WARPCODE_DEBUG === "1") {
      process.stderr.write(`[tools] onFileWritten failed: ${(error as Error).message}\n`);
    }
    return undefined;
  }
}
