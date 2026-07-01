import { describe, expect, it } from "vitest";

import {
  estimateTokens,
  groupMessagesByApiRound,
  trimOldMessages,
  compressToolResult,
  prepareForInference,
  getContextWindowSize,
} from "../src/context/index.js";
import { generateMessageId } from "../src/llm/message-id.js";
import type { LlmMessage } from "../src/llm/provider.js";

describe("estimateTokens", () => {
  it("returns 0 for empty messages", () => {
    expect(estimateTokens([])).toBe(0);
  });

  it("estimates text content", () => {
    const messages: LlmMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "hello world" }],
      },
    ];
    // 11 字符 + 5 结构 = 16，/3 * 1.15 ≈ 7
    expect(estimateTokens(messages)).toBeGreaterThan(0);
    expect(estimateTokens(messages)).toBeLessThan(20);
  });

  it("estimates tool_call content", () => {
    const messages: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            input: { path: "README.md" },
          },
        ],
      },
    ];
    expect(estimateTokens(messages)).toBeGreaterThan(0);
  });

  it("estimates tool_result content", () => {
    const messages: LlmMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "file contents go here",
          },
        ],
      },
    ];
    expect(estimateTokens(messages)).toBeGreaterThan(0);
  });

  it("scales with content length", () => {
    const shortMessage: LlmMessage = {
      role: "user",
      content: [{ type: "text", text: "hello" }],
    };
    const longMessage: LlmMessage = {
      role: "user",
      content: [{ type: "text", text: "hello".repeat(100) }],
    };
    expect(estimateTokens([longMessage])).toBeGreaterThan(
      estimateTokens([shortMessage]),
    );
  });
});

describe("groupMessagesByApiRound", () => {
  it("returns empty array for empty input", () => {
    expect(groupMessagesByApiRound([])).toEqual([]);
  });

  it("puts system prompt into its own group", () => {
    const messages: LlmMessage[] = [
      {
        role: "system",
        content: [{ type: "text", text: "You are LoopForge." }],
      },
    ];
    const groups = groupMessagesByApiRound(messages);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveLength(1);
    expect(groups[0][0].role).toBe("system");
  });

  it("groups messages by assistant id boundary", () => {
    const messages: LlmMessage[] = [
      {
        role: "system",
        content: [{ type: "text", text: "system" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "first question" }],
      },
      {
        id: "msg-1",
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            input: {},
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolCallId: "call_1", content: "ok" },
        ],
      },
      {
        id: "msg-2",
        role: "assistant",
        content: [{ type: "text", text: "second response" }],
      },
    ];
    const groups = groupMessagesByApiRound(messages);
    // 分组逻辑：
    // - System Prompt 单独成组
    // - user 消息开始第一组（current 收集），遇到第一个 assistant 时由于 current 非空触发分组
    // - 所以：[system] / [user-first] / [asst msg-1, user(tool_result), asst msg-2] 不对
    // 实际上：每个新 id 的 assistant 触发分组边界
    // [system] / [user] / [asst-msg1, user-tool_result] / [asst-msg2]
    expect(groups).toHaveLength(4);
    expect(groups[0][0].role).toBe("system");
    expect(groups[1]).toHaveLength(1); // 第一个 user
    expect(groups[2]).toHaveLength(2); // asst-msg1 + tool_result
    expect(groups[3]).toHaveLength(1); // asst-msg2
  });

  it("keeps tool_call and tool_result in the same group", () => {
    const messages: LlmMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "do something" }],
      },
      {
        id: "msg-1",
        role: "assistant",
        content: [
          { type: "tool_call", id: "call_1", name: "tool1", input: {} },
          { type: "tool_call", id: "call_2", name: "tool2", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolCallId: "call_1", content: "r1" },
          { type: "tool_result", toolCallId: "call_2", content: "r2" },
        ],
      },
    ];
    const groups = groupMessagesByApiRound(messages);
    // 第一个 user 单独一组，assistant + tool_result 一组
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveLength(1); // first user
    expect(groups[1]).toHaveLength(2); // assistant + tool_result
  });
});

describe("trimOldMessages", () => {
  function makeRound(id: string, text: string): LlmMessage[] {
    return [
      {
        role: "user",
        content: [{ type: "text", text: `user-${text}` }],
      },
      {
        id,
        role: "assistant",
        content: [{ type: "text", text: `assistant-${text}` }],
      },
    ];
  }

  it("does not trim when within limit", () => {
    const messages: LlmMessage[] = [
      {
        role: "system",
        content: [{ type: "text", text: "system" }],
      },
      ...makeRound("msg-1", "round1"),
      ...makeRound("msg-2", "round2"),
    ];
    const trimmed = trimOldMessages(messages, { keepRecentRounds: 5 });
    expect(trimmed).toEqual(messages);
  });

  it("preserves system prompt and recent rounds", () => {
    const messages: LlmMessage[] = [
      {
        role: "system",
        content: [{ type: "text", text: "system" }],
      },
      ...makeRound("msg-1", "round1"),
      ...makeRound("msg-2", "round2"),
      ...makeRound("msg-3", "round3"),
      ...makeRound("msg-4", "round4"),
      ...makeRound("msg-5", "round5"),
    ];
    // 分组结构（每个 round 有两个独立的 group：user 一组 + assistant 一组）:
    // [system] / [user-r1] / [asst-r1] / [user-r2] / [asst-r2] / ... 共 11 组
    // keepRecentRounds=2 → 保留 system + 最后 2 组 (asst-r4? 应该是 user-r5 + asst-r5)
    const trimmed = trimOldMessages(messages, { keepRecentRounds: 2 });
    expect(trimmed[0].role).toBe("system");
    // 最后一条仍是 assistant-round5
    const lastMsg = trimmed[trimmed.length - 1];
    expect(lastMsg.content[0]).toMatchObject({
      type: "text",
      text: "assistant-round5",
    });
    // 比起原始消息变少
    expect(trimmed.length).toBeLessThan(messages.length);
  });
});

describe("compressToolResult", () => {
  it("does not compress short content", () => {
    const content = "line1\nline2\nline3";
    const result = compressToolResult(content);
    expect(result.wasCompressed).toBe(false);
    expect(result.content).toBe(content);
  });

  it("compresses long content with head and tail", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line${i + 1}`);
    const content = lines.join("\n");
    const result = compressToolResult(content, {
      maxLines: 200,
      keepHead: 50,
      keepTail: 50,
    });
    expect(result.wasCompressed).toBe(true);
    expect(result.originalLineCount).toBe(500);
    // 头 50 + 省略标记 + 尾 50 = 102 行（带空行的省略标记会变成 3 行：开头空、省略、结尾空）
    expect(result.content).toContain("line1");
    expect(result.content).toContain("line500");
    expect(result.content).toContain("中间省略了");
  });

  it("uses default options when not provided", () => {
    const lines = Array.from({ length: 300 }, (_, i) => `line${i + 1}`);
    const content = lines.join("\n");
    const result = compressToolResult(content);
    expect(result.wasCompressed).toBe(true);
    expect(result.content).toContain("line1");
    expect(result.content).toContain("line300");
  });
});

describe("getContextWindowSize", () => {
  it("returns known size for Claude 3.5 Sonnet", () => {
    expect(getContextWindowSize("claude-3-5-sonnet-20240620")).toBe(200_000);
  });

  it("returns known size for GPT-4o", () => {
    expect(getContextWindowSize("gpt-4o")).toBe(128_000);
  });

  it("returns default for unknown model", () => {
    expect(getContextWindowSize("unknown-model")).toBe(128_000);
  });

  it("supports env override", () => {
    expect(getContextWindowSize("gpt-4o", 64_000)).toBe(64_000);
  });

  it("does fuzzy match", () => {
    // 模糊匹配：包含已知模型名称的字符串
    expect(getContextWindowSize("anthropic/claude-3-5-sonnet-20240620")).toBe(
      200_000,
    );
  });
});

describe("prepareForInference", () => {
  it("does not trim when within safe zone", () => {
    const messages: LlmMessage[] = [
      {
        role: "system",
        content: [{ type: "text", text: "system" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
    ];
    const result = prepareForInference({
      messages,
      model: "gpt-4o",
      contextWindowSize: 128_000,
    });
    expect(result.wasTrimmed).toBe(false);
    expect(result.strategy).toBe("none");
    expect(result.messages).toEqual(messages);
  });

  it("trims when exceeding warning threshold", () => {
    // 构造一组很长的消息：每条 60K 字符，总字符 6 条 * 60K = 360K 字符
    // 估算 token: 360_000 / 3 * 1.15 ≈ 138K tokens
    // contextWindowSize: 128K, reserveForOutput: 20K, warning threshold: 88K
    const longText = "x".repeat(60_000);
    const messages: LlmMessage[] = [
      {
        role: "system",
        content: [{ type: "text", text: "system" }],
      },
    ];
    for (let i = 0; i < 6; i++) {
      messages.push({
        role: "user",
        content: [{ type: "text", text: longText + i }],
      });
      messages.push({
        id: `msg-${i}`,
        role: "assistant",
        content: [{ type: "text", text: longText + i }],
      });
    }

    const result = prepareForInference({
      messages,
      model: "gpt-4o",
      contextWindowSize: 128_000,
      keepRecentRounds: 2,
    });

    expect(result.wasTrimmed).toBe(true);
    expect(result.strategy).toBe("trim");
    expect(result.messagesTrimmed).toBeGreaterThan(0);
    expect(result.messages.length).toBeLessThan(messages.length);
  });
});

describe("generateMessageId", () => {
  it("generates a non-empty string starting with msg-", () => {
    const id = generateMessageId();
    expect(id).toMatch(/^msg-/);
    expect(id.length).toBeGreaterThan(4);
  });

  it("generates unique ids", () => {
    const ids = new Set();
    for (let i = 0; i < 100; i++) {
      ids.add(generateMessageId());
    }
    expect(ids.size).toBe(100);
  });
});
