/**
 * 鼠标事件解析工具。
 *
 * SGR 鼠标追踪模式（1006）下，终端将鼠标事件编码为转义序列：
 *   ESC[<Cb;Cx;CyM  (按下)
 *   ESC[<Cb;Cx;Cym  (释放)
 *
 * Ink 在 raw mode 下剥掉 ESC 前缀后，剩余 "[<Cb;Cx;CyM/m" 作为 char 参数
 * 传入 useInput 回调。本模块提供纯函数解析这些序列。
 *
 * Cb 编码：
 *   0  = 左键按下，1 = 中键，2 = 右键，32 = 拖拽，64 = 滚轮上，65 = 滚轮下
 */

export type MouseEventType = "wheel_up" | "wheel_down" | "click" | "drag";

export interface ParsedMouseEvent {
  type: MouseEventType;
  x: number;
  y: number;
  button: "left" | "middle" | "right" | "none";
}

/** SGR 鼠标事件正则 */
const MOUSE_REGEX = /\[<(\d+);(\d+);(\d+)([Mm])/g;

/**
 * 从输入字符串中解析所有 SGR 鼠标事件。
 */
export function parseMouseEvents(input: string): ParsedMouseEvent[] {
  const events: ParsedMouseEvent[] = [];
  let match: RegExpExecArray | null;
  MOUSE_REGEX.lastIndex = 0;
  while ((match = MOUSE_REGEX.exec(input)) !== null) {
    const cb = parseInt(match[1]!, 10);
    const x = parseInt(match[2]!, 10);
    const y = parseInt(match[3]!, 10);

    const isWheel = (cb & 64) !== 0;
    const isMotion = (cb & 32) !== 0;
    const btnCode = cb & 0x03;

    if (isWheel) {
      events.push({
        type: btnCode === 1 ? "wheel_down" : "wheel_up",
        x,
        y,
        button: "none",
      });
    } else if (isMotion) {
      events.push({ type: "drag", x, y, button: "left" });
    } else {
      const button: "left" | "middle" | "right" | "none" =
        btnCode === 0 ? "left" : btnCode === 1 ? "middle" : btnCode === 2 ? "right" : "none";
      events.push({ type: "click", x, y, button });
    }
  }
  return events;
}

/**
 * 判断输入字符串是否包含 SGR 鼠标事件序列。
 */
export function containsMouseEvents(input: string): boolean {
  MOUSE_REGEX.lastIndex = 0;
  return MOUSE_REGEX.test(input);
}

/**
 * 启用/禁用终端鼠标追踪的转义序列。
 * 1000 = 点击/按钮事件跟踪
 * 1002 = 按钮事件 + 拖拽（不跟踪纯移动，避免大量移动事件淹没输入）
 * 1006 = SGR 编码（精确坐标，支持 >223 的大终端）
 *
 * 注意：不启用 1003（任意事件跟踪），否则鼠标移动时会产生大量事件
 * 被 useInput 当作可打印字符插入。
 */
export const ENABLE_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
export const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1002l\x1b[?1000l";
