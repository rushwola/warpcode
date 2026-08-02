/**
 * useCaretAnchor — 把物理终端光标停在输入框 caret 位置。
 *
 * v0.17：用于 iTerm2/VSCode/Ghostty 等非 Apple Terminal 终端。
 * macOS Terminal.app 由 session 层自动降级到 CLI 模式，不会进入此 hook。
 *
 * 每 50ms 轮询一次，覆盖 Ink 的 throttled 渲染对光标的隐藏。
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
      const promptContentTop = rows - promptHeight + 2;
      const row = Math.max(1, promptContentTop + caretLine);
      const col = Math.max(1, leftPadding + caretCol + 1);
      const seq = cursorPosition(row, col) + SHOW_CURSOR;
      if (seq !== lastWritten.current) {
        stdout.write(seq);
        lastWritten.current = seq;
      }
    };

    write();
    const interval = setInterval(write, 50);

    return () => {
      clearInterval(interval);
      try {
        stdout.write(SHOW_CURSOR);
      } catch {
        // ignore
      }
      lastWritten.current = "";
    };
  }, [stdout]);
}
