import { loadEnv } from "../config/env.js";
import { OpenAICompatibleProvider } from "../llm/openai-compatible.js";
import { createSessionLog } from "../persistence/session-log.js";
import { runRepl } from "./repl.js";

/**
 * CLI 启动入口。
 *
 * v0.1 的 main 只负责组合依赖：读取配置、创建 provider、创建 session log，
 * 然后把这些抽象传给 REPL。它不直接调用模型 SDK，也不直接读取 provider-specific
 * 配置，从而保持 main loop 和具体模型服务解耦。
 */
async function main(): Promise<void> {
  const env = loadEnv();
  const provider = new OpenAICompatibleProvider({
    apiKey: env.apiKey,
    baseUrl: env.baseUrl,
  });
  const sessionLog = await createSessionLog();

  await runRepl({
    provider,
    model: env.model,
    sessionLog,
  });
}

main().catch((error: unknown) => {
  /**
   * 顶层兜底错误处理。
   *
   * 这里避免把未捕获异常直接以复杂堆栈形式暴露给用户。开发阶段如果需要更详细的
   * stack trace，可以后续增加 debug 配置。
   */
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
