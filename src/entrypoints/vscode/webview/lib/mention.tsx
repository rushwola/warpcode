/**
 * v1.2.1 PR 7：@ 提及补全面板（Preact 组件）。
 *
 * 状态机：idle / open / selected。三态机决策简单，避免与复杂 IME 互动。
 *
 * 触发协议（Chat.tsx 调用）：
 *   trigger(triggerChar: `@`, anchorOffset: number, query: string)
 *   navigate(direction: "up" | "down")
 *   select() → 返回选中的 path 或 null
 *   cancel()
 */

import { h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

export type MentionResult = {
  path: string;
  score: number;
};

export type MentionState = {
  /** @ 字符在 textarea 中的 offset（用于 select 时替换） */
  anchorOffset: number;
  /** @ 之后到当前光标的 query（不含 @） */
  query: string;
  /** 候选结果（已排序） */
  results: MentionResult[];
  /** 当前选中索引（键盘 ↑↓ 导航） */
  selectedIndex: number;
};

export type MentionPanelProps = {
  state: MentionState | null;
  onSelect: (path: string) => void;
  /** Query 变化时由 Chat.tsx 接收并触发查询；本组件不直接发 postMessage。 */
};

export function MentionPanel({ state, onSelect }: MentionPanelProps) {
  if (!state) return null;
  const { results, selectedIndex } = state;
  if (results.length === 0) {
    return (
      h("div", { class: "mention-panel" },
        h("div", { class: "mention-empty" }, "no matching files"),
      )
    );
  }
  return (
    h("div", { class: "mention-panel", role: "listbox" },
      results.map((r, i) =>
        h("div", {
          key: r.path,
          class: `mention-item${i === selectedIndex ? " mention-item-selected" : ""}`,
          role: "option",
          "aria-selected": i === selectedIndex,
          // 鼠标点击会立即选中（无 Enter）；键盘 Enter/Tab 由 Chat.tsx 拦截
          onMouseDown: (e: MouseEvent) => {
            e.preventDefault();  // 阻止 textarea blur
            onSelect(r.path);
          },
        }, r.path),
      )
    )
  );
}

/**
 * 触发协议工具函数：从当前 textarea 文本 + caret 位置识别 @ 触发。
 *
 * 规则：从 textarea 开头扫到 caret：
 *   - 找最近的空白或起始位置
 *   - 检查是否紧跟 @（中间不能有其他字符）
 *   - 如果是，提取 @ 之后到 caret 的 query
 *
 * 返回 null 表示不触发。Chat.tsx 在 onInput 时调用。
 */
export function detectMention(
  text: string,
  caretOffset: number,
): { anchorOffset: number; query: string } | null {
  if (caretOffset <= 0 || caretOffset > text.length) return null;
  // 找最近一个 whitespace 或 string start
  const before = text.slice(0, caretOffset);
  const match = /(^|\s)@(\S*)$/u.exec(before);
  if (!match) return null;
  const anchorOffset = (match.index ?? 0) + match[1].length;
  const query = match[2] ?? "";
  return { anchorOffset, query };
}

/**
 * 把 @mention 面板选中插入到 textarea。
 * Returns the new value + new caret position.
 *
 * 关键：插入 `@<path>` 后是否补空格取决于 `after` 是否有内容：
 *  - `after` 为空（用户在 @ 触发后还没输入）→ 补一个空格，让用户能继续输入下一个 token
 *  - `after` 非空（用户已经输入了后续字符，如 " before @au more"）→ 不补空格，保留原文
 */
export function applyMentionSelection(
  value: string,
  state: MentionState,
  selectedPath: string,
): { value: string; caretOffset: number } {
  const before = value.slice(0, state.anchorOffset);
  const after = value.slice(state.anchorOffset + 1 + state.query.length);
  const inserted = "@" + selectedPath + (after.length > 0 ? "" : " ");
  const newValue = before + inserted + after;
  const newCaret = before.length + inserted.length;
  return { value: newValue, caretOffset: newCaret };
}
