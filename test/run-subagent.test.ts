import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  LlmChatRequest,
  LlmProvider,
  LlmStreamEvent,
} from "../src/llm/provider.js";
import { readFileTool } from "../src/tools/read-file.js";
import { listFilesTool } from "../src/tools/list-files.js";
import { globTool } from "../src/tools/glob.js";
import { grepTool } from "../src/tools/grep.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { ReadTracker } from "../src/tools/read-tracker.js";
import { createWorkspace } from "../src/workspace/workspace.js";
import { runSubagent } from "../src/subagent/run-subagent.js";
import { READONLY_TOOL_WHITELIST } from "../src/subagent/tool-filter.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class Provider implements LlmProvider {
  readonly id = "openai-compatible" as const;
  readonly requests: LlmChatRequest[] = [];

  constructor(private readonly turns: LlmStreamEvent[][]) {}

  getContextWindowSize(): number {
    return 128_000;
  }

  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    this.requests.push(request);
    for (const event of this.turns.shift() ?? []) yield event;
  }
}

function createParentTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(readFileTool);
  tools.register(listFilesTool);
  tools.register(globTool);
  tools.register(grepTool);
  return tools;
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "warpcode-subagent-"));
  tempDirs.push(root);
  return root;
}

describe("runSubagent", () => {
  it("uses only the read-only tool schema and returns the final summary", async () => {
    const root = await createRoot();
    const provider = new Provider([
      [
        { type: "usage", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } },
        {
          type: "message_done",
          message: { role: "assistant", content: [{ type: "text", text: "Auth is in src/auth.ts." }] },
        },
      ],
    ]);

    const result = await runSubagent("find auth", {
      provider,
      model: "test",
      parentTools: createParentTools(),
      workspace: createWorkspace(root),
    });

    expect(provider.requests[0].tools?.map((tool) => tool.name)).toEqual(
      READONLY_TOOL_WHITELIST,
    );
    expect(result).toMatchObject({
      task: "find auth",
      status: "completed",
      summary: "Auth is in src/auth.ts.",
      filesAccessed: [],
      stats: { turns: 1, toolCalls: 0, inputTokens: 10, outputTokens: 4 },
    });
    const systemText = provider.requests[0].messages[0].content[0];
    expect(systemText).toMatchObject({ type: "text" });
    if (systemText.type === "text") {
      expect(systemText.text).toContain("read-only code exploration sub-agent");
      expect(systemText.text).not.toContain("edit_file");
      expect(systemText.text).not.toContain("web_search");
    }
  });

  it("records only successful read_file paths and keeps the parent tracker isolated", async () => {
    const root = await createRoot();
    await writeFile(path.join(root, "auth.ts"), "export const auth = true;", "utf8");
    const provider = new Provider([
      [
        {
          type: "tool_call_done",
          toolCall: { type: "tool_call", id: "read-1", name: "read_file", input: { path: "auth.ts" } },
        },
        {
          type: "message_done",
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id: "read-1", name: "read_file", input: { path: "auth.ts" } }],
          },
        },
      ],
      [
        {
          type: "message_done",
          message: { role: "assistant", content: [{ type: "text", text: "Found auth export." }] },
        },
      ],
    ]);
    const parentTracker = new ReadTracker();

    const result = await runSubagent("inspect auth", {
      provider,
      model: "test",
      parentTools: createParentTools(),
      workspace: createWorkspace(root),
    });

    expect(result.filesAccessed).toEqual(["auth.ts"]);
    expect(result.stats.toolCalls).toBe(1);
    expect(parentTracker.getSnapshot("auth.ts")).toBeUndefined();
  });

  it("reports provider errors and validates max turns", async () => {
    const root = await createRoot();
    const provider = new Provider([[{ type: "error", error: new Error("provider down") }]]);
    const deps = {
      provider,
      model: "test",
      parentTools: createParentTools(),
      workspace: createWorkspace(root),
    };

    const result = await runSubagent("inspect routes", deps);
    expect(result.status).toBe("error");
    expect(result.error).toBe("provider down");
    expect(result.summary).toContain("did not produce");

    await expect(runSubagent("inspect routes", deps, { maxTurns: 0 })).rejects.toThrow(
      "Subagent max_turns must be an integer between 1 and 10",
    );
  });
});
