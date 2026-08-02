/**
 * useCaretAnchor — 把物理终端光标停在输入框 caret 位置。
 *
 * v0.17：修复 macOS Terminal.app + IME 崩溃。详见
 * docs/incidents/0001-tui-ime-crash-macos-terminal.md。
 *
 * 实现要点：
 *   - 不再用 50ms 轮询。轮询会在 IME 组字过程中持续写 ANSI 序列，
 *     疑似干扰 Terminal.app 的候选窗渲染。
 *   - 改为在每次 React commit 后通过 setImmediate 写入一次光标定位。
 *     setImmediate 在 I/O 阶段执行，比 setTimeout 更早，且在 Ink 的 throttle
 *     渲染之后，避免和 Ink 的写冲突。
 *   - 只在 caret 坐标变化时才写，减少 stdout 流量。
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
  const lastWritten = useRef<string>("");
  // 用 ref 持有最新 input，避免把整个 input 作为 useEffect 依赖导致频繁重新订阅。
  const inputRef = useRef(input);
  inputRef.current = input;

  useEffect(() => {
    if (!stdout.isTTY) return;

    // 在 Ink 的渲染（throttled 32ms）完成之后，I/O 阶段写光标定位。
    // setImmediate 保证在当前事件循环末尾、下次渲染前执行。
    const apply = () => {
      const { hidden, rows, promptHeight, caretLine, caretCol, leftPadding } = inputRef.current;
      if (hidden) {
        if (lastWritten.current !== HIDE_CURSOR) {
          stdout.write(HIDE_CURSOR);
          lastWritten.current = HIDE_CURSOR;
        }
        return;
      }
      // promptHeight 含 2 个边框行；第一行内容在顶边框下一行
      const promptContentTop = rows - promptHeight + 2;
      const row = Math.max(1, promptContentTop + caretLine);
      const col = Math.max(1, leftPadding + caretCol + 1);
      const seq = cursorPosition(row, col) + SHOW_CURSOR;
      if (seq !== lastWritten.current) {
        stdout.write(seq);
        lastWritten.current = seq;
      }
    };

    apply();
    const immediate = setImmediate(apply);
    // 监听 stdin 数据：每次按键后重定位光标。IME 组字的每一步都会有 stdin 数据，
    // 这样在 IME 菜单弹出前光标已在正确位置。
    const onData = () => setImmediate(apply);
    const stdin = process.stdin;
    if (stdin.isTTY) stdin.on("data", onData);

    return () => {
      clearImmediate(immediate);
      if (stdin.isTTY) stdin.off("data", onData);
      try {
        stdout.write(SHOW_CURSOR);
      } catch {
        // ignore
      }
      lastWritten.current = "";
    };
  }, [stdout]);
}
