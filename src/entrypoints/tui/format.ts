/**
 * TUI 展示格式化辅助函数。
 */

/** Spinner 帧动画字符（dots 样式，10 帧循环） */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** 获取指定索引的 spinner 帧 */
export function getSpinnerFrame(idx: number): string {
  return SPINNER_FRAMES[idx % SPINNER_FRAMES.length];
}

/** 格式化 token 数量 */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** 格式化 token 用量显示 */
export function formatUsage(totalTokens: number): string {
  return `${formatTokens(totalTokens)} tok`;
}

/** 格式化毫秒耗时 */
export function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

/** 格式化已用时间（秒，无小数） */
export function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds >= 60) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}m${s}s`;
  }
  return `${seconds}s`;
}

/** 截断字符串到指定长度，超出部分用省略号表示 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

/** 统计字符串的显示宽度（中文/emoji 占 2 列） */
export function stringWidth(s: string): number {
  let width = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    // CJK 统一表意、全角、emoji 等宽字符
    if (
      (code >= 0x1100 && code <= 0x115f) || // Hangul
      (code >= 0x2e80 && code <= 0xa4cf) || // CJK radicals
      (code >= 0xac00 && code <= 0xd7a3) || // Hangul
      (code >= 0xf900 && code <= 0xfaff) || // CJK compat
      (code >= 0xfe30 && code <= 0xfe6f) || // CJK compat forms
      (code >= 0xff00 && code <= 0xff60) || // Fullwidth
      (code >= 0xffe0 && code <= 0xffe6) || // Fullwidth signs
      (code >= 0x1f300 && code <= 0x1f9ff) || // Emoji
      (code >= 0x20000 && code <= 0x2fffd)    // CJK Ext
    ) {
      width += 2;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // 低代理，跳过（由高代理计算宽度）
      continue;
    } else {
      width += 1;
    }
  }
  return width;
}

/** 按显示宽度截断字符串 */
export function truncateByWidth(text: string, maxWidth: number): string {
  let width = 0;
  let result = "";
  for (const ch of text) {
    const w = stringWidth(ch);
    if (width + w > maxWidth) {
      return result + "…";
    }
    result += ch;
    width += w;
  }
  return result;
}

/** Todo 统计 */
export function getTodoStats(todos: Array<{ status: string }>): {
  total: number;
  completed: number;
} {
  const completed = todos.filter((t) => t.status === "completed").length;
  return { total: todos.length, completed };
}
