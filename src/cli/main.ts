import { loadEnv } from "../config/env.js";
import { createLlmProvider } from "../llm/factory.js";
import { createSessionLog } from "../persistence/session-log.js";
import { loadPermissionPolicy } from "../permissions/config.js";
import { PermissionGate } from "../permissions/gate.js";
import { createWorkspace } from "../workspace/workspace.js";
import { editFileTool } from "../tools/edit-file.js";
import { bashTool } from "../tools/bash.js";
import { ToolExecutor } from "../tools/executor.js";
import { globTool } from "../tools/glob.js";
import { grepTool } from "../tools/grep.js";
import { listFilesTool } from "../tools/list-files.js";
import { readFileTool } from "../tools/read-file.js";
import { ReadTracker } from "../tools/read-tracker.js";
import { ToolRegistry } from "../tools/registry.js";
import { webFetchTool } from "../tools/web-fetch.js";
import { createWebSearchTool } from "../tools/web-search.js";
import { writeFileTool } from "../tools/write-file.js";
import { createSearchProvider } from "../web/search-provider-factory.js";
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
  /** session log 先创建，后续 REPL 会把 message / tool_call / tool_result 持续写入这里。 */
  const sessionLog = await createSessionLog();

  /**
   * Workspace 绑定当前进程启动目录，作为所有文件工具的安全边界。
   *
   * 后续 permission config 也基于 workspace root 读取 `.loopforge/config.json`。
   */
  const workspace = createWorkspace();

  /**
   * 读取当前 workspace 的权限策略。
   *
   * 如果 `.loopforge/config.json` 不存在，会使用内置默认策略；如果配置文件存在但非法，
   * loadPermissionPolicy 会抛出清晰错误，避免静默忽略用户配置。
   */
  const permissionPolicy = await loadPermissionPolicy(workspace);

  /** PermissionGate 是 ToolExecutor 前的统一权限门控。 */
  const permissionGate = new PermissionGate(permissionPolicy);

  /** ReadTracker 记录当前 session 中完整 read_file 的快照，供写入工具做安全检查。 */
  const readTracker = new ReadTracker();

  /** ToolRegistry 保存当前 CLI 暴露给模型的所有工具定义。 */
  const tools = new ToolRegistry();

  tools.register(readFileTool);
  tools.register(listFilesTool);
  tools.register(globTool);
  tools.register(grepTool);
  tools.register(editFileTool);
  tools.register(writeFileTool);
  tools.register(bashTool);

  /**
   * 网络检索工具按需注册。
   *
   * 只有配置了 LOOPFORGE_WEB_SEARCH_PROVIDER 才创建 search provider 并注册 web_search /
   * web_fetch。未配置时这两个工具根本不进 registry，模型看不到、也无法调用，保持开箱即用、
   * 零网络依赖。web_fetch 虽然不需要 key，但本阶段跟随搜索 provider 一起启用。
   */
  if (env.webSearch) {
    const searchProvider = createSearchProvider({
      provider: env.webSearch.provider,
      apiKey: env.webSearch.apiKey,
      baseUrl: env.webSearch.baseUrl,
    });
    tools.register(createWebSearchTool(searchProvider));
    tools.register(webFetchTool);
  }

  const toolExecutor = new ToolExecutor(tools, permissionGate);

  await runRepl({
    provider,
    model: env.model,
    sessionLog,
    tools,
    toolExecutor,
    toolBusinessContext: {
      workspace,
      readTracker,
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
