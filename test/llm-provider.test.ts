import { describe, expect, it } from "vitest";

import { getMessageText, type LlmMessage } from "../src/llm/provider.js";

describe("LLM provider-neutral message helpers", () => {
  it("joins text content blocks from an internal message", () => {
    const message: LlmMessage = {
      role: "assistant",
      content: [
        { type: "text", text: "Hello" },
        { type: "text", text: ", AgentLoom" },
      ],
    };

    expect(getMessageText(message)).toBe("Hello, AgentLoom");
  });
});
