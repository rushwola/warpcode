import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

import { runAgent } from "../agent/run-agent.js";
import type { LlmMessage, LlmProvider } from "../llm/provider.js";
import type { SessionLog } from "../persistence/session-log.js";
import { ToolExecutor } from "../tools/executor.js";
import type { ToolContext } from "../tools/types.js";
import { ToolRegistry } from "../tools/registry.js";

/**
 * REPL 运行所需的依赖。
 *
 * CLI 层只负责用户交互和简单渲染。真正的模型调用、工具执行循环交给 runAgent，
 * 具体工具能力通过 ToolRegistry / ToolExecutor / ToolContext 注入。
 */
export type RunReplOptions = {
  provider: LlmProvider;
  model: string;
  sessionLog: SessionLog;
  tools: ToolRegistry;
  toolExecutor: ToolExecutor;
  toolContext: ToolContext;
};

/**
 * v0.3 使用的只读 workspace inspection system message。
 *
 * 这里只声明当前阶段已经具备的只读读取 / 搜索工具，不提前声称拥有编辑、bash 等能力。
 * prompt 里也不写入本机绝对 workspace root，避免把本地路径泄漏进 session log。
 */
const SYSTEM_MESSAGE: LlmMessage = {
  role: "system",
  content: [
    {
      type: "text",
      text: [
        "You are LoopForge, a from-scratch local coding agent harness under development.",
        "You are operating in read-only workspace inspection mode.",
        "You can inspect the current workspace using read_file, list_files, glob, and grep.",
        "Use paths relative to the workspace root when calling file tools.",
        "You cannot access files outside the workspace.",
        "You cannot edit files, run shell commands, or modify the workspace.",
        "For project understanding tasks, use list_files, glob, and grep to discover relevant files before reading many files one by one.",
        "Be concise and clear.",
      ].join("\n"),
    },
  ],
};

/**
 * 启动 v0.2 的交互式 agent REPL。
 *
 * REPL 持有跨用户输入的 `messages`，每次用户输入后调用 runAgent 完成当前 agent run。
 * runAgent 返回新的 messages 后，REPL 再把它保存下来用于下一轮输入。
 */
export async function runRepl(options: RunReplOptions): Promise<void> {
  const rl = createInterface({ input, output });
  let messages: LlmMessage[] = [SYSTEM_MESSAGE];

  console.log("LoopForge");
  console.log("A from-scratch local coding agent harness.");
  console.log("");
  console.log("Type your message. Use /exit to quit. Use /clear to reset chat history.");
  console.log("");

  try {
    while (true) {
      const userInput = (await rl.question("> ")).trim();

      if (!userInput) {
        continue;
      }

      if (userInput === "/exit") {
        await options.sessionLog.write({
          type: "session_end",
          id: options.sessionLog.id,
          endedAt: new Date().toISOString(),
        });
        return;
      }

      if (userInput === "/clear") {
        /**
         * /clear 只清空当前进程内的对话上下文，不删除 session log。
         * session log 的职责是记录发生过什么，而不是表示当前上下文的最新状态。
         */
        messages = [SYSTEM_MESSAGE];
        console.log("Chat history cleared.");
        continue;
      }

      const userMessage = createUserMessage(userInput);
      messages = [...messages, userMessage];
      await options.sessionLog.write({ type: "message", message: userMessage });

      const previousMessageCount = messages.length;
      const result = await runAgent({
        provider: options.provider,
        model: options.model,
        messages,
        tools: options.tools,
        toolExecutor: options.toolExecutor,
        toolContext: options.toolContext,
        callbacks: {
          onTextDelta(text) {
            process.stdout.write(text);
          },
          async onToolCall(toolCall) {
            process.stdout.write(`\n[tool_call] ${toolCall.name} ${JSON.stringify(toolCall.input)}\n`);
            await options.sessionLog.write({ type: "tool_call", toolCall });
          },
          async onToolResult(toolResult) {
            const status = toolResult.isError ? "failed" : "succeeded";
            process.stdout.write(`[tool_result] ${toolResult.toolCallId} ${status}\n\n`);
            await options.sessionLog.write({ type: "tool_result", toolResult });
          },
        },
      });

      messages = result.messages;

      /**
       * runAgent 内部会追加 assistant message 和 tool_result message。这里把新增的
       * message 事件写入 session log。tool_call / tool_result 过程事件已经在 callback 中写入。
       */
      for (const message of messages.slice(previousMessageCount)) {
        await options.sessionLog.write({ type: "message", message });
      }

      if (result.stopReason === "max_turns") {
        console.log(`Agent stopped after reaching max turns (${result.turnCount}).`);
      }

      if (result.stopReason === "error") {
        console.log("Agent stopped because the model provider returned an error.");
      }

      process.stdout.write("\n");
    }
  } finally {
    rl.close();
    await options.sessionLog.close();
  }
}

/**
 * 创建一条用户文本消息。
 *
 * 这里集中创建 message，是为了让 CLI 不到处手写 content block 结构。后续增加
 * 更多 block 类型时，可以继续保留这个 helper 作为文本消息的统一入口。
 */
function createUserMessage(text: string): LlmMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
  };
}
