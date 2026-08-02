/**
 * useCaretAnchor — 持续把物理终端光标停在输入框 caret 位置。
 *
 * 背景：Ink v5 在挂载时调用 cliCursor.hide() 隐藏光标，log-update 每帧也会再次 hide。
 * 但 macOS Terminal.app 的 IME（五笔/拼音）在切换输入法时会尝试在当前光标位置弹候选词菜单；
 * 光标被隐藏且位置不对时，HIToolbox 触发 heap corruption bug，整个 Terminal.app 闪退。
 *
 * 为什么用 50ms 轮询而不是 useEffect：
 *   Ink 的渲染是 throttle(32ms)，实际 stdout.write 可能在 React effect 之后才发生，
 *   会把我们在 effect 里写的 SHOW_CURSOR 覆盖/抵消。轮询确保：
 *     1. 光标始终可见
 *     2. 光标位置始终在 caret 处
 *     3. 即使 Ink 重写整个屏幕，50ms 内会被纠正回来
 *   IME 菜单的创建是用户按键后的同步动作，50ms 的延迟对用户不可感知。
 *
 * 参考：docs/incidents/0001-tui-ime-crash-macos-terminal.md
 */

import { useEffect, useRef } from "react";

export interface CaretAnchorInput {
  rows: number;
  promptHeight: number;
  caretLine: number;
  caretCol: number;
  leftPadding: number;
  hidden: boolean;
}

const SHOW_CURSOR = "\x1b[?25h";
const HIDE_CURSOR = "\x1b[?25l";

function cursorPosition(row: number, col: number): string {
  return `\x1b[${row};${col}H`;
}

export function useCaretAnchor(input: CaretAnchorInput, stdout: NodeJS.WriteStream): void {
  // 用 ref 存最新 input，避免轮询 interval 重建
  const inputRef = useRef(input);
  inputRef.current = input;
  const lastWritten = useRef<string>("");

  useEffect(() => {
    if (!stdout.isTTY) return;

    const write = () => {
      const { hidden, rows, promptHeight, caretLine, caretCol, leftPadding } = inputRef.current;
      if (hidden) {
        if (lastWritten.current !== HIDE_CURSOR) {
          stdout.write(HIDE_CURSOR);
          lastWritten.current = HIDE_CURSOR;
        }
        return;
      }
      // promptHeight includes 2 borders (top+bottom). Top border is at row
      // (rows - promptHeight + 1); first content line is one row below that.
      const promptContentTop = rows - promptHeight + 2;
      const row = Math.max(1, promptContentTop + caretLine);
      const col = Math.max(1, leftPadding + caretCol + 1);
      const seq = cursorPosition(row, col) + SHOW_CURSOR;
      if (seq !== lastWritten.current) {
        stdout.write(seq);
        lastWritten.current = seq;
      }
    };

    // 立即写一次，然后每帧（约 16ms）检查
    write();
    const interval = setInterval(write, 50);

    return () => {
      clearInterval(interval);
      // 卸载时把光标恢复到屏幕底部并显示（对冲 Ink 的 hide）
      try {
        stdout.write(SHOW_CURSOR);
      } catch {
        // stdout 可能已关闭，忽略
      }
      lastWritten.current = "";
    };
  }, [stdout]);
}
