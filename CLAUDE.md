# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目目的

LoopForge 是一个从零实现的本地编程 Agent Harness。项目刻意避免使用 agent / harness 框架：模型 SDK 可以作为 API 通信层使用，但 agent loop、tool execution、permissions、context management、memory、skills、hooks、subagent orchestration 等核心 harness 能力都应在本仓库中自行实现。

当前代码库处于 v0.6.2 Bash Safety Hardening 阶段，包含 provider-independent LLM 抽象、OpenAI-compatible provider adapter、JSONL session log、manual tool loop，`read_file` / `list_files` / `glob` / `grep` 四个只读 workspace 工具，`edit_file` / `write_file` 文件编辑工具，在 workspace root 下执行命令的 `bash` 工具，受控网络检索工具 `web_search` / `web_fetch`，以及在 ToolExecutor 前统一做权限决策的 PermissionGate。`bash` 走 two-phase（prepare → confirm → commit）流程，支持 timeout 和输出截断，非零退出码不视为错误以支撑 verify loop。v0.6.2 起，`bash` 命令经规则分类器归到 `BashRiskLevel`（read_only / test_or_build / workspace_write / network_or_external / dangerous）：PermissionGate 据此差异化处置——dangerous 默认拒绝（bypassPermissions 也不放行），network_or_external 强制确认 / dontAsk 下拒绝；命令通过 `src/shell/` 的 ShellProvider 抽象执行（显式 shell 路径探测、环境变量白名单、超时终止整棵进程树），输出经 secret 脱敏后再回灌。网络检索是可选能力：只有配置 `LOOPFORGE_WEB_SEARCH_PROVIDER` 才注册 web 工具；`web_search` 通过 search provider 抽象接第三方搜索服务（首发 Tavily），`web_fetch` 把抓回内容视为不可信数据（转文本 → Unicode 净化 → 截断 → 边界包裹）。下一阶段是 v0.7 Session Persistence。

## 开发命令

本项目使用 npm 和 Node.js 22+。

- 安装依赖：`npm install`
- 启动 CLI：`npm run dev`
- 运行全部测试（watch 模式）：`npm test`
- 以单次执行模式运行测试：`npm test -- --run`
- 运行单个测试文件：`npm test -- --run test/basic.test.ts`
- 执行类型检查：`npm run typecheck`

当前还没有配置 build、lint 或 format 脚本。

## 本地配置

当前版本使用 OpenAI-compatible provider adapter。运行 `npm run dev` 前，需要提供 `.env` 配置。

可从 [.env.example](.env.example) 复制：

```env
LOOPFORGE_PROVIDER=openai-compatible
LOOPFORGE_API_KEY=<api-key>
LOOPFORGE_MODEL=<model-name>
LOOPFORGE_BASE_URL=<openai-compatible-base-url>
```

约束：

- CLI、main loop、session log 不应直接读取具体模型服务的专属配置。
- 配置层统一读取 `LOOPFORGE_*`，provider adapter 负责映射到 SDK 参数。
- `.env` 已被 `.gitignore` 忽略，不应提交。

网络检索为可选能力，默认不启用。如需启用，额外配置（详见 [.env.example](.env.example)）：

```env
LOOPFORGE_WEB_SEARCH_PROVIDER=tavily
LOOPFORGE_WEB_SEARCH_API_KEY=<api-key>
# 可选：覆盖默认地址，用于代理 / 自建网关 / 国内中转
LOOPFORGE_WEB_SEARCH_BASE_URL=<custom-endpoint>
```

不配置 `LOOPFORGE_WEB_SEARCH_PROVIDER` 时，`web_search` / `web_fetch` 工具不注册，模型无法调用。

## 架构概览

当前结构：

- `src/cli/main.ts` 是 CLI 启动入口。它只负责组合依赖：读取配置、创建 provider、创建 workspace、注册工具、创建 session log，然后启动 REPL。
- `src/cli/repl.ts` 是当前交互入口。它维护 `LlmMessage[]`，读取用户输入，并通过 callbacks 展示工具调用 / 工具结果。
- `src/config/env.ts` 负责读取 `.env` / 环境变量中的 `LOOPFORGE_*` 配置。
- `src/llm/provider.ts` 定义 LoopForge 内部的 LLM message、stream event、chat request 和 provider interface。harness core 依赖这些抽象，而不是依赖具体 SDK 类型。
- `src/llm/openai-compatible.ts` 使用 `openai` SDK 调用 OpenAI-compatible Chat Completions API，并把 SDK stream chunk 转换为 LoopForge 内部 `LlmStreamEvent`。
- `src/persistence/session-log.ts` 定义 `SessionLogEvent`，并写入 `.loopforge/sessions/*.jsonl`。生命周期事件不是 `LlmMessage`，只有 `message` 事件携带 `message: LlmMessage`。
- `src/agent/run-agent.ts` 实现 manual agent loop，负责模型调用、tool call 收集、ToolExecutor 执行和 tool_result 回灌。
- `src/tools/` 定义工具类型、注册表、执行器、只读工具，写入工具 `edit_file` / `write_file`，命令执行工具 `bash`，以及网络检索工具 `web_search` / `web_fetch`。写入工具依赖 `ReadTracker`、diff preview 和 permission interaction；`bash` 通过 two-phase prepare/commit 暴露命令预览，经 `bash-risk.ts` 风险分类、`secret-redaction.ts` 输出脱敏，并通过 `src/shell/` 的 ShellProvider 执行；web 工具同样走 two-phase，`web_fetch` 把抓回内容视为不可信数据处理。
- `src/shell/` 定义 ShellProvider 抽象、工厂（懒缓存）、bash 实现和 shell 路径探测，把命令执行的跨平台差异、环境变量白名单和进程树终止收敛到一处（与 `src/llm/`、`src/web/` 的 provider 抽象同构）。
- `src/web/` 定义 SearchProvider 抽象、search provider 工厂和 Tavily 适配器，用于把不同搜索服务的响应翻译成统一结构（与 `src/llm/` 的 provider 抽象同构）。
- `src/permissions/` 定义 PermissionBehavior、PermissionDecision、PermissionMode、PermissionPolicy、PermissionGate 和 `.loopforge/config.json` 配置读取。
- `src/workspace/` 集中 workspace root 管理、path safety、目录读取、递归遍历、默认忽略目录和安全文本写入。
- `src/utils/product.ts` 保存 CLI 和测试共用的产品元信息。
- `src/utils/errors.ts` 定义项目基础错误类型。
- `docs/roadmap.md` 是长期渐进式产品路线图。
- `docs/stages/v0.6.2-bash-safety-hardening.md` 是当前阶段的实现指导和验收标准。

根据 roadmap 规划，后续模块边界如下：

- `src/agent/`：manual agent loop、message handling、stop reason 处理和任务状态。
- `src/tools/`：tool definitions、registry、executor 和 permission 集成。
- `src/workspace/`：workspace root 管理、path safety 和文件访问边界。
- `src/context/`：system prompt 组装、context trimming（上下文裁剪 / 压缩）、summary、memory / skill 注入。

## 需要保持的项目原则

- 保持 harness 实现显式、可读；不要引入 LangChain、LlamaIndex、AutoGen、CrewAI、Semantic Kernel、SDK tool runner 或 managed agent runtime 来实现核心 loop 行为。
- main loop 应保持极简，只依赖 LoopForge 内部抽象接口和数据结构；不要让具体 provider、SDK 类型、SDK stream chunk 或服务商专属配置泄漏到 main loop。
- 代码注释必须使用中文，并重点解释非显然逻辑、模块边界和 harness 机制。
- 优先按照 `docs/roadmap.md` 中的小阶段渐进实现；每个阶段都应保持可运行、可验证。
- 早期阶段尽量保持依赖最少，只在当前阶段确实需要时再引入库。
- 后续引入文件写入、shell 执行等有副作用能力时，应把它们作为需要权限控制的 harness 功能处理。
