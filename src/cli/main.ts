import { loadEnv } from "../config/env.js";
import { createLlmProvider } from "../llm/factory.js";
import { createSessionLog } from "../persistence/session-log.js";
import { createWorkspace } from "../workspace/workspace.js";
import { editFileTool } from "../tools/edit-file.js";
import { ToolExecutor } from "../tools/executor.js";
import { globTool } from "../tools/glob.js";
import { grepTool } from "../tools/grep.js";
import { listFilesTool } from "../tools/list-files.js";
import { readFileTool } from "../tools/read-file.js";
import { ReadTracker } from "../tools/read-tracker.js";
import { ToolRegistry } from "../tools/registry.js";
import { writeFileTool } from "../tools/write-file.js";
import { runRepl } from "./repl.js";

/**
 * CLI 启动入口。
 *
 * main 只负责组合依赖：读取配置、创建 provider、创建 workspace、注册工具、创建
 * session log，然后把这些抽象传给 REPL。它不直接调用模型 SDK，也不直接执行工具。
 */
async function main(): Promise<void> {
  const env = loadEnv();
  const provider = createLlmProvider({
    provider: env.provider,
    apiKey: env.apiKey,
    baseUrl: env.baseUrl,
  });
  const sessionLog = await createSessionLog();
  const workspace = createWorkspace();
  const readTracker = new ReadTracker();
  const tools = new ToolRegistry();

  tools.register(readFileTool);
  tools.register(listFilesTool);
  tools.register(globTool);
  tools.register(grepTool);
  tools.register(editFileTool);
  tools.register(writeFileTool);

  const toolExecutor = new ToolExecutor(tools);

  await runRepl({
    provider,
    model: env.model,
    sessionLog,
    tools,
    toolExecutor,
    toolContext: {
      workspace,
      readTracker,
      requestApproval() {
        throw new Error("requestApproval must be provided by the REPL runtime.");
      },
    },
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
