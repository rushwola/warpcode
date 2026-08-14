import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runAgent } from "../src/agent/run-agent.js";
import type {
  LlmChatRequest,
  LlmProvider,
  LlmStreamEvent,
} from "../src/llm/provider.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";
import { PermissionGate } from "../src/permissions/gate.js";
import { globTool } from "../src/tools/glob.js";
import { grepTool } from "../src/tools/grep.js";
import { listFilesTool } from "../src/tools/list-files.js";
import { readFileTool } from "../src/tools/read-file.js";
import { ReadTracker } from "../src/tools/read-tracker.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createSubagentTool } from "../src/tools/subagent-tool.js";
import { createWorkspace } from "../src/workspace/workspace.js";
import { READONLY_TOOL_WHITELIST } from "../src/subagent/tool-filter.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/**
 * 按 system prompt 和任务文本路由响应，避免并发子 Agent 共享一个 turns.shift() 队列。
 */
class RoutingProvider implements LlmProvider {
  readonly id = "openai-compatible" as const;
  readonly requests: LlmChatRequest[] = [];

  getContextWindowSize(): number {
    return 128_000;
  }

  async *streamChat(request: LlmChatRequest): AsyncIterable<LlmStreamEvent> {
    this.requests.push(request);
    const systemText = request.messages[0]?.content[0]?.type === "text"
      ? request.messages[0].content[0].text
      : "";

    if (systemText.includes("read-only code exploration sub-agent")) {
      const task = request.messages
        .flatMap((message) => message.content)
        .find((block) => block.type === "text" && /auth|routing/.test(block.text));
      const isAuth = task?.type === "text" && task.text.includes("auth");
      const file = isAuth ? "auth.ts" : "routes.ts";
      const hasToolResult = request.messages.some((message) =>
        message.content.some((block) => block.type === "tool_result"),
      );

      if (!hasToolResult) {
        const id = `read-${file}`;
        yield {
          type: "tool_call_done",
          toolCall: { type: "tool_call", id, name: "read_file", input: { path: file } },
        };
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id, name: "read_file", input: { path: file } }],
          },
        };
        return;
      }

      yield {
        type: "message_done",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `Summary for ${file}` }],
        },
      };
      return;
    }

    const hasSubagentResult = request.messages.some((message) =>
      message.content.some((block) =>
        block.type === "tool_result" && block.toolCallId === "subagents",
      ),
    );
    if (hasSubagentResult) {
      yield {
        type: "message_done",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Combined auth and routing findings." }],
        },
      };
      return;
    }

    const input = {
      tasks: [
        { description: "inspect auth code" },
        { description: "inspect routing code" },
      ],
    };
    yield {
      type: "tool_call_done",
      toolCall: { type: "tool_call", id: "subagents", name: "run_subagent", input },
    };
    yield {
      type: "message_done",
      message: {
        role: "assistant",
        content: [{ type: "tool_call", id: "subagents", name: "run_subagent", input }],
      },
    };
  }
}

describe("read-only subagent integration", () => {
  it("isolates child tool loops and returns only the batch summary to the parent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "warpcode-subagent-integration-"));
    tempDirs.push(root);
    await writeFile(path.join(root, "auth.ts"), "export const auth = true;", "utf8");
    await writeFile(path.join(root, "routes.ts"), "export const routes = [];", "utf8");

    const workspace = createWorkspace(root);
    const provider = new RoutingProvider();
    const tools = new ToolRegistry();
    tools.register(readFileTool);
    tools.register(listFilesTool);
    tools.register(globTool);
    tools.register(grepTool);
    tools.register(createSubagentTool({ provider, model: "test", parentTools: tools, workspace }));

    const result = await runAgent(
      {
        provider,
        model: "test",
        tools,
        toolExecutor: new ToolExecutor(tools, new PermissionGate(DEFAULT_PERMISSION_POLICY)),
      },
      {
        messages: [
          { role: "system", content: [{ type: "text", text: "You are the parent." }] },
          { role: "user", content: [{ type: "text", text: "Explore auth and routing." }] },
        ],
        toolExecutionContext: {
          businessContext: { workspace, readTracker: new ReadTracker() },
          requestPermission: async () => ({ status: "rejected" }),
        },
      },
    );

    expect(result.stopReason).toBe("done");
    expect(result.messages.at(-1)?.content).toEqual([
      { type: "text", text: "Combined auth and routing findings." },
    ]);

    const parentToolCalls = result.messages.flatMap((message) =>
      message.content.filter((block) => block.type === "tool_call"),
    );
    expect(parentToolCalls.map((block) => block.name)).toEqual(["run_subagent"]);

    const parentToolResult = result.messages
      .flatMap((message) => message.content)
      .find((block) => block.type === "tool_result" && block.toolCallId === "subagents");
    expect(parentToolResult?.type).toBe("tool_result");
    if (parentToolResult?.type === "tool_result") {
      expect(parentToolResult.content).toContain("Summary for auth.ts");
      expect(parentToolResult.content).toContain("Summary for routes.ts");
      expect(parentToolResult.content).toContain("Files: auth.ts");
      expect(parentToolResult.content).toContain("Files: routes.ts");
    }

    const childRequests = provider.requests.filter((request) => {
      const first = request.messages[0]?.content[0];
      return first?.type === "text" && first.text.includes("read-only code exploration sub-agent");
    });
    expect(childRequests).toHaveLength(4);
    for (const request of childRequests) {
      expect(request.tools?.map((tool) => tool.name)).toEqual(READONLY_TOOL_WHITELIST);
    }
  });
});
