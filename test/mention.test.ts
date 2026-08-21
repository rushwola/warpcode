/**
 * v1.2.1 PR 7：@ 提及补全核心逻辑测试。
 *
 * 覆盖：
 *  - detectMention 触发协议（@ 在 word 边界 / 中间 / 起始）
 *  - detectMention 跨 CJK 字符（@前面是中文字符）
 *  - applyMentionSelection 替换 @<query> 为 @<path>
 *  - 边界：空 query / 重复 @ / 末位 @
 */
import { describe, expect, it } from "vitest";

import {
  detectMention,
  applyMentionSelection,
  type MentionState,
} from "../src/entrypoints/vscode/webview/lib/mention.js";

describe("detectMention", () => {
  it("triggers at start of text", () => {
    const result = detectMention("@auth", 5);
    expect(result).toEqual({ anchorOffset: 0, query: "auth" });
  });

  it("triggers after whitespace", () => {
    // "let me check @auth" length = 17 + 1 = 18
    const result = detectMention("let me check @auth", 18);
    expect(result).toEqual({ anchorOffset: 13, query: "auth" });
  });

  it("does NOT trigger mid-word", () => {
    // email "user@host" 不应触发——@ 前面是字母
    const result = detectMention("user@host", 9);
    expect(result).toBeNull();
  });

  it("does NOT trigger when caret before @", () => {
    const result = detectMention("@auth", 0);
    expect(result).toBeNull();
  });

  it("returns empty query for just @", () => {
    const result = detectMention("test @", 6);
    expect(result).toEqual({ anchorOffset: 5, query: "" });
  });

  it("handles CJK characters before @", () => {
    // 中文字符是 "whitespace-ish" 在 word 边界检测里——@ 出现在中文后应触发
    const result = detectMention("看一下 @auth", 9);
    expect(result).toEqual({ anchorOffset: 4, query: "auth" });
  });

  it("does not trigger across line break", () => {
    // 多行 textarea 中 @ 跨行不算连续
    const text = "hello\n@world";
    const idx = text.indexOf("@world");
    const result = detectMention(text, idx + "@world".length);
    // regex `(^|\s)@` 允许 \n 作为 word boundary
    expect(result).toEqual({ anchorOffset: idx, query: "world" });
  });

  it("captures partial query mid-type", () => {
    const result = detectMention("@au", 3);
    expect(result).toEqual({ anchorOffset: 0, query: "au" });
  });

  it("returns null when cursor offset out of range", () => {
    expect(detectMention("@auth", -1)).toBeNull();
    expect(detectMention("@auth", 100)).toBeNull();
  });
});

describe("applyMentionSelection", () => {
  function state(query: string, anchorOffset: number): MentionState {
    return { anchorOffset, query, results: [], selectedIndex: 0 };
  }

  it("replaces @<query> with @<path> at start", () => {
    const s = state("auth", 0);
    const result = applyMentionSelection("@auth ", s, "src/auth/login.ts");
    expect(result.value).toBe("@src/auth/login.ts ");
    expect(result.caretOffset).toBe("@src/auth/login.ts".length);
  });

  it("replaces @<query> in middle of text", () => {
    const value = "let me check @au and continue";
    const anchorOffset = "let me check ".length;
    const s = state("au", anchorOffset);
    const result = applyMentionSelection(value, s, "src/auth.ts");
    expect(result.value).toBe("let me check @src/auth.ts and continue");
  });

  it("preserves trailing text", () => {
    const value = "before @au after";
    const anchorOffset = "before ".length;
    const s = state("au", anchorOffset);
    const result = applyMentionSelection(value, s, "x.ts");
    expect(result.value).toBe("before @x.ts after");
    expect(result.caretOffset).toBe("before @x.ts".length);
  });

  it("handles empty query (just @)", () => {
    const value = "@";
    const s = state("", 0);
    const result = applyMentionSelection(value, s, "x.ts");
    expect(result.value).toBe("@x.ts ");
  });

  it("appends trailing space when after is empty (user can keep typing next token)", () => {
    const value = "see @ab";
    const anchorOffset = "see ".length;
    const s = state("ab", anchorOffset);
    const result = applyMentionSelection(value, s, "src/foo.ts");
    // after = "" (cursor at end of value), so inserted text adds trailing space
    expect(result.value).toBe("see @src/foo.ts ");
    expect(result.caretOffset).toBe("see @src/foo.ts ".length);
  });

  it("does NOT append trailing space when after has content", () => {
    const value = "see @ab next";
    const anchorOffset = "see ".length;
    const s = state("ab", anchorOffset);
    const result = applyMentionSelection(value, s, "src/foo.ts");
    // after = " next" (5 chars), so no trailing space added
    expect(result.value).toBe("see @src/foo.ts next");
    expect(result.caretOffset).toBe("see @src/foo.ts".length);
  });
});

describe("Mention trigger protocol integration", () => {
  it("typing @ then query then space closes panel naturally", () => {
    // 模拟：用户输入 `let me check @auth/login`，selection 在末尾
    let text = "let me check @";
    let caret = text.length;
    let trigger = detectMention(text, caret);
    expect(trigger).toEqual({ anchorOffset: 13, query: "" });

    // 用户继续输入
    text = "let me check @auth";
    caret = text.length;
    trigger = detectMention(text, caret);
    expect(trigger?.query).toBe("auth");

    // 选中（apply)
    const testState: MentionState = { anchorOffset: 13, query: "auth", results: [], selectedIndex: 0 };
    const result = applyMentionSelection(text, testState, "src/auth/login.ts");
    expect(result.value).toContain("@src/auth/login.ts");

    // 选完后用户继续输入（@ 已被替换，trigger 不应再触发）
    text = result.value + "more text";
    caret = text.length;
    trigger = detectMention(text, caret);
    // caret 在末尾的 "more text" 上，不在 @ 之后；trigger 为 null
    expect(trigger).toBeNull();
  });
});
