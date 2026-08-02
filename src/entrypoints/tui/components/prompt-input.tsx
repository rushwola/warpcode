/**
 * PromptInput 组件：底部多行输入框。
 *
 * 参考 Claude Code 输入体验：
 * - 多行支持（Shift+Enter 换行，Enter 发送）
 * - 光标定位（左右键移动、Home/End 跳首尾）
 * - 输入历史（↑/↓ 切换之前发送的消息）
 * - Backspace/Delete 正确处理（含 UTF-16 代理对）
 * - Ctrl+U 清空到行首
 * - IME/粘贴支持（多字符 char 直接插入）
 * - Slash 命令高亮（/exit /clear /skill 等）
 * - 自动高度（1~6 行）
 */

import React, { useState, useCallback, useRef, useEffect } from "react";
import { Box, Text, useInput } from "ink";
import { containsMouseEvents } from "../../shared/mouse-events.js";

type Props = {
  /** 是否禁用输入（agent 正在处理或等待权限） */
  readonly disabled: boolean;
  /** 是否有活跃的权限请求（显示提示而非输入框） */
  readonly permissionActive: boolean;
  /** 输入历史（之前发送的消息，用于 ↑/↓ 导航） */
  readonly history: string[];
  /** 终端宽度 */
  readonly width: number;
  /** 提交消息回调 */
  readonly onSubmit: (text: string) => void;
  /**
   * 上报 caret 在 PromptInput 内部的行/列位置（0-based）。
   * v0.17：用于 useCaretAnchor 把物理光标停到 caret 处，修复 macOS Terminal.app + IME 崩溃。
   */
  readonly onCaretMove?: (caret: { line: number; col: number; linesCount: number }) => void;
};

const MAX_VISIBLE_LINES = 6;

/** 安全删除最后一个字符（处理代理对） */
function deleteLastChar(s: string): string {
  if (s.length === 0) return s;
  const lastCode = s.charCodeAt(s.length - 1);
  if (lastCode >= 0xdc00 && lastCode <= 0xdfff && s.length >= 2) {
    return s.slice(0, -2);
  }
  return s.slice(0, -1);
}

/** 删除光标后的字符 */
function deleteNextChar(s: string, cursor: number): string {
  if (cursor >= s.length) return s;
  const nextCode = s.charCodeAt(cursor);
  // 高代理后面跟低代理，一起删
  if (nextCode >= 0xd800 && nextCode <= 0xdbff && cursor + 1 < s.length) {
    return s.slice(0, cursor) + s.slice(cursor + 2);
  }
  return s.slice(0, cursor) + s.slice(cursor + 1);
}

/** 判断字符串是否全部为可打印字符 */
function isPrintableString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/** 检查是否是 slash 命令 */
function isSlashCommand(text: string): string | null {
  if (!text.startsWith("/")) return null;
  const match = text.match(/^\/([a-z_]+)/);
  return match ? match[1]! : null;
}

export function PromptInput({ disabled, permissionActive, history, width, onSubmit, onCaretMove }: Props) {
  const [text, setText] = useState("");
  const [cursor, setCursor] = useState(0);
  /** 历史导航：-1 = 正在编辑新文本，>=0 = 浏览历史 */
  const [historyIdx, setHistoryIdx] = useState(-1);
  /** 历史导航开始前的草稿文本 */
  const draftRef = useRef("");

  /** 在光标位置插入文本 */
  const insertAtCursor = useCallback((insert: string) => {
    setText((prev) => {
      const before = prev.slice(0, cursor);
      const after = prev.slice(cursor);
      return before + insert + after;
    });
    setCursor((c) => c + insert.length);
    setHistoryIdx(-1);
  }, [cursor]);

  /** 提交消息 */
  const submit = useCallback(() => {
    const trimmed = text.trim();
    if (trimmed) {
      onSubmit(trimmed);
      setText("");
      setCursor(0);
      setHistoryIdx(-1);
    }
  }, [text, onSubmit]);

  useInput(
    (char, key) => {
      // 过滤鼠标事件序列，防止被当作可打印字符插入
      if (containsMouseEvents(char)) return;
      if (permissionActive) return;
      if (disabled && !key.backspace && !key.delete && !key.escape) return;

      // ── Enter 发送 ──
      if (key.return) {
        // Shift+Enter 换行
        if (key.shift) {
          insertAtCursor("\n");
          return;
        }
        submit();
        return;
      }

      // ── Backspace 删除光标前字符 ──
      const code = char.length === 1 ? char.charCodeAt(0) : 0;
      const isBackspace =
        key.backspace ||
        key.delete ||
        (key.ctrl && char === "h") ||
        code === 8 ||
        code === 127;
      if (isBackspace) {
        if (cursor > 0) {
          setText((prev) => {
            const before = prev.slice(0, cursor);
            const after = prev.slice(cursor);
            const newBefore = deleteLastChar(before);
            setCursor(newBefore.length);
            return newBefore + after;
          });
          setHistoryIdx(-1);
        }
        return;
      }

      // Delete 删除光标后字符
      if (key.delete && !key.backspace) {
        setText((prev) => deleteNextChar(prev, cursor));
        return;
      }

      // ── Ctrl+U 清空到行首 ──
      if (key.ctrl && char === "u") {
        setText((prev) => prev.slice(cursor));
        setCursor(0);
        return;
      }

      // ── Escape 清空 ──
      if (key.escape) {
        setText("");
        setCursor(0);
        setHistoryIdx(-1);
        return;
      }

      // ── 左右键移动光标 ──
      if (key.leftArrow) {
        setCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.rightArrow) {
        setCursor((c) => Math.min(text.length, c + 1));
        return;
      }
      // Home (ESC[H) / End (ESC[F)
      if (char === "\x1b[H" || (key as any).home) {
        setCursor(0);
        return;
      }
      if (char === "\x1b[F" || (key as any).end) {
        setCursor(text.length);
        return;
      }

      // ── 上下键导航历史 ──
      if (key.upArrow) {
        if (history.length === 0) return;
        if (historyIdx === -1) {
          // 开始浏览历史，保存当前草稿
          draftRef.current = text;
          const idx = history.length - 1;
          setHistoryIdx(idx);
          setText(history[idx]!);
          setCursor(history[idx]!.length);
        } else if (historyIdx > 0) {
          const idx = historyIdx - 1;
          setHistoryIdx(idx);
          setText(history[idx]!);
          setCursor(history[idx]!.length);
        }
        return;
      }
      if (key.downArrow) {
        if (historyIdx === -1) return;
        if (historyIdx < history.length - 1) {
          const idx = historyIdx + 1;
          setHistoryIdx(idx);
          setText(history[idx]!);
          setCursor(history[idx]!.length);
        } else {
          // 回到草稿
          setHistoryIdx(-1);
          setText(draftRef.current);
          setCursor(draftRef.current.length);
        }
        return;
      }

      if (disabled) return;

      // ── 可打印字符（含多字符 IME/粘贴） ──
      if (char && isPrintableString(char)) {
        insertAtCursor(char);
      }
    },
    { isActive: !permissionActive },
  );

  // ── 权限等待提示 ──
  if (permissionActive) {
    return (
      <Box borderStyle="single" borderColor="yellow" paddingX={1}>
        <Text color="yellow" bold>
          ⚠️ Waiting for permission... Press [A] to approve or [D] to deny
        </Text>
      </Box>
    );
  }

  // ── 渲染输入框 ──
  // 文本按宽度折行，光标位置映射到行/列
  const contentWidth = Math.max(20, width - 4); // 边框 + 前缀
  const prefix = "❯ ";

  // 折行：把 text + 光标位置拆成多行
  const lines: { text: string; cursorCol: number }[] = [];
  let currentLine = "";
  let currentLineCursor = -1;

  for (let i = 0; i <= text.length; i++) {
    const atCursor = i === cursor;
    // 处理换行符
    if (i < text.length && text[i] === "\n") {
      lines.push({ text: currentLine, cursorCol: atCursor ? currentLine.length : currentLineCursor });
      currentLine = "";
      currentLineCursor = -1;
      continue;
    }
    // 检查宽度
    const ch = i < text.length ? text[i]! : "";
    const chWidth = ch ? (ch.charCodeAt(0) > 127 ? 2 : 1) : 0;

    if (currentLine.length + chWidth > contentWidth && currentLine.length > 0) {
      lines.push({ text: currentLine, cursorCol: currentLineCursor });
      currentLine = "";
      currentLineCursor = -1;
    }

    if (atCursor) {
      currentLineCursor = currentLine.length;
    }
    if (ch) {
      currentLine += ch;
    }
  }
  lines.push({ text: currentLine, cursorCol: currentLineCursor });

  // 可见行数：至少显示 MIN_INPUT_LINES 行，内容多了增长到 MAX_VISIBLE_LINES
  const MIN_INPUT_LINES = 3;
  const displayLineCount = Math.max(MIN_INPUT_LINES, Math.min(lines.length, MAX_VISIBLE_LINES));

  // Slash 命令检测
  const slashCmd = isSlashCommand(text);

  // 构造显示行（填充空行到最小高度）
  const displayLines: { text: string; cursorCol: number }[] = [];
  for (let i = 0; i < displayLineCount; i++) {
    if (i < lines.length) {
      displayLines.push(lines[i]!);
    } else {
      displayLines.push({ text: "", cursorCol: -1 });
    }
  }

  // v0.17：把 caret 位置上报给父组件，用于物理光标停放（修复 macOS Terminal.app + IME 崩溃）。
  // displayLines 是实际渲染的行，caret 可能在任意一行；用 useEffect 保证在 render 后上报。
  const caretLineIdx = displayLines.findIndex((l) => l.cursorCol >= 0);
  useEffect(() => {
    if (!onCaretMove) return;
    if (caretLineIdx < 0) return;
    onCaretMove({
      line: caretLineIdx,
      col: displayLines[caretLineIdx]!.cursorCol,
      linesCount: displayLineCount,
    });
  }, [caretLineIdx, caretLineIdx >= 0 ? displayLines[caretLineIdx]?.cursorCol : -1, displayLineCount, onCaretMove]);

  return (
    <Box flexDirection="column" borderStyle="single" paddingX={1} width={width}>
      {displayLines.map((line, i) => (
        <Box key={i}>
          <Text bold color={slashCmd ? "cyan" : "white"}>
            {i === 0 ? prefix : "  "}
          </Text>
          {line.cursorCol >= 0 ? (
            <>
              <Text color={slashCmd ? "cyan" : undefined}>
                {line.text.slice(0, line.cursorCol)}
              </Text>
              <Text inverse>
                {line.text[line.cursorCol] ?? " "}
              </Text>
              <Text>{line.text.slice(line.cursorCol + 1)}</Text>
            </>
          ) : (
            <Text color={slashCmd ? "cyan" : undefined}>{line.text || " "}</Text>
          )}
        </Box>
      ))}
      {lines.length > MAX_VISIBLE_LINES ? (
        <Text dimColor>… {lines.length - MAX_VISIBLE_LINES} more lines</Text>
      ) : null}
    </Box>
  );
}
