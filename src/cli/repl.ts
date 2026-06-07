import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

import type { LlmMessage, LlmProvider } from "../llm/provider.js";
import type { SessionLog } from "../persistence/session-log.js";

/**
 * REPL 运行所需的依赖。
 *
 * CLI 层只依赖 provider 抽象和 session log 抽象，不直接依赖具体模型 SDK。
 * 这样后续替换 provider 或调整日志实现时，不需要改交互循环的核心结构。
 */
export type RunReplOptions = {
  provider: LlmProvider;
  model: string;
  sessionLog: SessionLog;
};

/**
 * v0.1 使用的最小 system message。
 *
 * 这里明确告诉模型当前阶段没有工具能力，避免模型声称自己可以读文件、执行命令
 * 或修改代码。后续 v0.2 引入 tool loop 后，再扩展这部分 system prompt。
 */
const SYSTEM_MESSAGE: LlmMessage = {
  role: "system",
  content: [
    {
      type: "text",
      text: [
        "You are LoopForge, a from-scratch local coding agent harness under development.",
        "In this stage, you can only chat with the user. You do not have tools yet.",
        "Be concise and clear.",
      ].join("\n"),
    },
  ],
};

/**
 * 启动 v0.1 的最小交互式聊天循环。
 *
 * 这个函数是 main loop 的早期雏形：它维护 `LlmMessage[]`，把用户输入转换成
 * message，调用 provider.streamChat，并消费 provider 返回的统一事件流。
 *
 * 目前它只处理三类事件：
 * - text_delta：实时输出到终端。
 * - message_done：把完整 assistant message 加入上下文并写入 session log。
 * - error：显示错误信息。
 */
export async function runRepl(options: RunReplOptions): Promise<void> {
  const rl = createInterface({ input, output });
  const messages: LlmMessage[] = [SYSTEM_MESSAGE];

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
        messages.splice(0, messages.length, SYSTEM_MESSAGE);
        console.log("Chat history cleared.");
        continue;
      }

      const userMessage = createTextMessage("user", userInput);
      messages.push(userMessage);
      await options.sessionLog.write({ type: "message", message: userMessage });

      await streamAssistantResponse({
        provider: options.provider,
        model: options.model,
        messages,
        sessionLog: options.sessionLog,
      });
    }
  } finally {
    rl.close();
    await options.sessionLog.close();
  }
}

/**
 * 调用 provider，并把统一 stream event 映射到 CLI 行为。
 *
 * provider adapter 负责把底层 SDK chunk 聚合成完整 assistant message。这里不做
 * delta 拼接，只消费 text_delta 做实时显示，并在 message_done 时保存完整消息。
 */
async function streamAssistantResponse(input: {
  provider: LlmProvider;
  model: string;
  messages: LlmMessage[];
  sessionLog: SessionLog;
}): Promise<void> {
  process.stdout.write("\n");

  for await (const event of input.provider.streamChat({
    model: input.model,
    messages: input.messages,
  })) {
    switch (event.type) {
      case "text_delta":
        process.stdout.write(event.text);
        break;

      case "message_done":
        input.messages.push(event.message);
        await input.sessionLog.write({ type: "message", message: event.message });
        process.stdout.write("\n\n");
        break;

      case "error":
        console.error(`\n${event.error.message}\n`);
        break;
    }
  }
}

/**
 * 创建一条纯文本 LlmMessage。
 *
 * 这里集中创建 message，是为了让 CLI 不到处手写 content block 结构。后续增加
 * 更多 block 类型时，可以继续保留这个 helper 作为文本消息的统一入口。
 */
function createTextMessage(role: "user" | "assistant", text: string): LlmMessage {
  return {
    role,
    content: [{ type: "text", text }],
  };
}
