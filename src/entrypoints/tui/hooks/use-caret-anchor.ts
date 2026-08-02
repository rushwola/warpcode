/**
 * useCaretAnchor — 每帧渲染后把物理终端光标停在输入框 caret 位置。
 *
 * 背景：Ink v5 在挂载时调用 cliCursor.hide() 永久隐藏终端光标，且渲染结束后不显式移动
 * 光标位置。IME（五笔/拼音等）需要在当前光标位置弹出候选词菜单；在 macOS Terminal.app
 * 下，光标隐藏 + 位置不在输入框会触发 HIToolbox 的 heap corruption bug，整个终端闪退。
 *
 * 修复：监听 App 布局变化（rows / promptHeight / caretLine 等），每帧把光标定位到输入框
 * caret 的屏幕绝对坐标并显示出来。IME 据此定位候选窗，避开崩溃路径。
 *
 * 参考：docs/incidents/0001-tui-ime-crash-macos-terminal.md
 */

import { useEffect, useRef } from "react";

export interface CaretAnchorInput {
  /** 终端总行数（Ink useTerminalSize 给的 rows） */
  rows: number;
  /** PromptInput 组件在屏幕上占的高度（行），包含边框 */
  promptHeight: number;
  /**
   * caret 所在行在 PromptInput **内部** 的 0-based 索引（0 = 输入框第一行）。
   * PromptInput 内部按 width 折行后，需要把这个索引报上来。
   */
  caretLine: number;
  /** caret 在该行的 0-based 列。 */
  caretCol: number;
  /** 边框/padding 左偏移（PromptInput 外层 Box paddingX=1 + border，通常是 2）。 */
  leftPadding: number;
  /** 是否当前应该隐藏光标（如权限确认框、 spinner 运行时）。 */
  hidden: boolean;
}

const SHOW_CURSOR = "\x1b[?25h";
const HIDE_CURSOR = "\x1b[?25l";

/** 生成 CSI row;col H —— 把光标移到 1-based 绝对坐标。 */
function cursorPosition(row: number, col: number): string {
  return `\x1b[${row};${col}H`;
}

export function useCaretAnchor(input: CaretAnchorInput, stdout: NodeJS.WriteStream): void {
  // 缓存上一次写入的序列，避免每帧重复写相同的 ANSI（会增加无谓的 stdout 流量）。
  const lastWritten = useRef<string>("");

  useEffect(() => {
    if (input.hidden) {
      if (lastWritten.current !== HIDE_CURSOR) {
        stdout.write(HIDE_CURSOR);
        lastWritten.current = HIDE_CURSOR;
      }
      return;
    }

    // PromptInput 是 App 最底部的固定块；它的顶部行 = rows - promptHeight + 1（1-based）。
    // caret 在内部第 caretLine 行，所以绝对行号 = top + caretLine。
    const promptTop = input.rows - input.promptHeight + 1;
    const row = Math.max(1, promptTop + input.caretLine);
    // PromptInput 外层 Box 有 paddingX=1 和 border；行首还会有 "❯ " 前缀（2 列）。
    // 我们用 leftPadding 由调用方传入，统一在那里计算。
    const col = Math.max(1, input.leftPadding + input.caretCol + 1);

    const seq = cursorPosition(row, col) + SHOW_CURSOR;
    if (seq !== lastWritten.current) {
      stdout.write(seq);
      lastWritten.current = seq;
    }
  });

  // 卸载时恢复光标（Ink 自己的 componentWillUnmount 也会 show，但我们写过 hide 要对冲）。
  useEffect(() => {
    return () => {
      stdout.write(SHOW_CURSOR);
      lastWritten.current = "";
    };
  }, [stdout]);
}
