# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目目的

LoopForge 是一个从零实现的本地编程 Agent Harness。项目刻意避免使用 agent / harness 框架：模型 SDK 可以作为 API 通信层使用，但 agent loop、tool execution、permissions、context management、memory、skills、hooks、subagent orchestration 等核心 harness 能力都应在本仓库中自行实现。

**当前定位：面向程序员用户的代码 agent**。LoopForge 不追求"一个 harness 通吃所有 agent 类型"——这是一个不现实的目标。设计取舍、Core/App 分层、未来演进路径详见 [docs/philosophy.md](docs/philosophy.md)。**写代码前请先读这份哲学文档**，它定义了哪些方向不要走。

当前代码库处于 v0.9 Plan & Todo 阶段，包含 provider-independent LLM 抽象、OpenAI-compatible provider adapter、JSONL session log、manual tool loop，`read_file` / `list_files` / `glob` / `grep` 四个只读 workspace 工具，`edit_file` / `write_file` 文件编辑工具，在 workspace root 下执行命令的 `bash` 工具，受控网络检索工具 `web_search` / `web_fetch`，`update_todo` 结构化任务状态工具，以及在 ToolExecutor 前统一做权限决策的 PermissionGate。`bash` 走 two-phase（prepare → confirm → commit）流程，支持 timeout 和输出截断，非零退出码不视为错误以支撑 verify loop。v0.6.2 起，`bash` 命令经规则分类器归到 `BashRiskLevel`（read_only / test_or_build / workspace_write / network_or_external / dangerous）：PermissionGate 据此差异化处置——dangerous 默认拒绝（bypassPermissions 也不放行），network_or_external 强制确认 / dontAsk 下拒绝；命令通过 `src/shell/` 的 ShellProvider 抽象执行（显式 shell 路径探测、环境变量白名单、超时终止整棵进程树），输出经 secret 脱敏后再回灌。网络检索是可选能力：只有配置 `LOOPFORGE_WEB_SEARCH_PROVIDER` 才注册 web 工具；`web_search` 通过 search provider 抽象接第三方搜索服务（首发 Tavily），`web_fetch` 把抓回内容视为不可信数据（转文本 → Unicode 净化 → 截断 → 边界包裹）。v0.7 新增会话持久化能力：独立 metadata 文件、`session list` / `session resume` / `session replay` 子命令、启动时"继续上次会话"提示、分层架构重构（cli/agent/persistence 三层职责清晰）。v0.8 新增 Context Manager（`src/context/`）：在每次调用模型前先估算 token 用量（字符数 ÷ 3 × 1.15 安全系数），超过警戒阈值（context window - 20K 输出预留 - 20K buffer）时按 API round 整组裁剪早期历史；工具结果支持回灌前压缩（头 + 尾 + 省略标记）；LlmMessage 加 id 字段用于按 assistant.message.id 做 API round 分组，保证同一推理链不被拆开；`LlmProvider.getContextWindowSize()` 接口提供内置模型映射 + `LOOPFORGE_CONTEXT_WINDOW` 环境变量覆盖。v0.9 新增 Todo 任务状态管理（`src/todo/`）：`update_todo` 工具（完全覆盖语义），每次模型调用前把 todo state 作为独立 system 消息注入到最新 user 消息之前（保护 prompt caching），全部完成自动清空，CLI 实时展示复选框进度，session resume 时从消息历史中反向扫描恢复 todo state；可通过 `LOOPFORGE_DISABLE_TODO=1` 禁用。下一阶段是 v0.10 Git Workflow（详见 [docs/stages/v0.10-git-workflow.md](docs/stages/v0.10-git-workflow.md)），在 bash 工具之上叠加 git 专项护栏：bash-risk 分类器细化 git/gh 子命令风险等级、read_only bash 命令自动放行、git 高危操作（force push / push 到保护分支 / `git config --global` / `gh pr merge`）硬拒绝、git 破坏性操作（`reset --hard` / `clean -fd`）强制确认，system prompt 加入 git 工作流指引，gh CLI 能力检测与渐进启用。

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

当前结构（v0.7 三层架构）：

### CLI 层（`src/cli/`）- 纯交互/展示
- `main.ts`：CLI 入口，负责参数解析和命令分发（`session list` / `session resume` / `session replay`）。
- `repl.ts`：交互式 REPL 循环，支持 `initialMessages` 恢复会话上下文。
- `args.ts`：命令行参数解析器，支持 `session` 子命令和 `--name` 选项。
- `list.ts`：会话列表格式化展示。
- `replay.ts`：会话回放只读展示。

### Agent 核心层（`src/agent/`）- 业务逻辑/流程编排
- `bootstrap.ts`：全局依赖组装（组合根），负责创建 provider、workspace、工具注册表、权限门、工具执行器等基础设施。
- `run-agent.ts`：manual agent loop，负责模型调用、tool call 收集、ToolExecutor 执行和 tool_result 回灌。
- `session/manager.ts`：会话管理用例，`prepareNewSession` 新建会话、`prepareResumeSession` 恢复会话上下文、`listSessions` 获取会话列表。

### Persistence 层（`src/persistence/`）- 纯数据读写
- `session-log.ts`：定义 `SessionLogEvent`，写入 `.loopforge/sessions/*.jsonl`。生命周期事件不是 `LlmMessage`，只有 `message` 事件携带 `message: LlmMessage`。**注意：v0.7 起移除了 `session_end` 事件**。
- `session-metadata.ts`：会话元数据读写，包含 provider、model、name、createdAt、lastActiveAt、turnCount 等，每个会话独立 `.meta.json` 文件。
- `session-reader.ts`：JSONL 解析、坏行跳过、上下文重建（只提取 message 事件）。

### 基础设施层
- `src/config/env.ts`：环境变量读取。
- `src/llm/provider.ts`：LLM provider 抽象接口，提供 `getContextWindowSize()` 方法。
- `src/llm/context-window.ts`：模型 context window 大小映射表 + 环境变量覆盖。
- `src/llm/message-id.ts`：消息 id 生成（用于 API round 分组）。
- `src/context/`：Context Manager（v0.8）。
  - `token-estimate.ts`：字符数估算 token 用量（÷3 × 1.15）。
  - `group-by-api-round.ts`：按 assistant.message.id 边界做 API round 分组。
  - `trimmer.ts`：早期消息裁剪、工具结果压缩（头 + 尾 + 省略标记）。
  - `index.ts`：`prepareForInference()` 主入口，每次调用模型前做阈值判断。
- `src/todo/`：Todo 任务状态管理（v0.9）。
  - `types.ts`：TodoItem / TodoStatus / TodoSessionState 类型定义。
  - `tool.ts`：`update_todo` 工具实现（完全覆盖语义）。
  - `prompt.ts`：工具描述和使用教育文案（引导模型何时用）。
  - `inject.ts`：`injectTodoState()` 把当前 todos 作为独立 system 消息注入。
  - `extract.ts`：`extractTodosFromMessages()` 从消息历史反向扫描恢复 todo state。
- `src/tools/`：工具类型、注册表、执行器、各工具实现。
- `src/shell/`：ShellProvider 抽象和实现。
- `src/web/`：SearchProvider 抽象和实现。
- `src/permissions/`：PermissionGate、权限策略、配置读取。
- `src/workspace/`：工作区根目录管理、路径安全。
- `src/utils/product.ts`：产品元信息。
- `src/utils/errors.ts`：基础错误类型。

### 文档
- `docs/roadmap.md`：长期渐进式产品路线图。
- `docs/stages/v0.7-session-persistence.md`：v0.7 实现指导和验收标准。
- `docs/stages/v0.8-context-manager.md`：v0.8 实现指导和验收标准。
- `docs/stages/v0.9-plan-and-todo.md`：v0.9 实现指导和验收标准。
- `docs/stages/v0.10-git-workflow.md`：下一阶段 v0.10 的实现指导和验收标准。
- `docs/architecture.md`：架构总览。

根据 roadmap 规划，后续模块边界如下：

- `src/agent/session/`：会话生命周期、持久化恢复、回放。
- `src/agent/`：agent loop、message handling、stop reason、任务状态。
- `src/tools/`：tool definitions、registry、executor 和 permission 集成。
- `src/workspace/`：workspace root 管理、path safety 和文件访问边界。
- `src/context/`：✅ v0.8 已实现 - token estimate、API round 分组、消息裁剪、工具结果压缩；后续将加入 system prompt 组装、summary、memory / skill 注入。
- `src/todo/`：✅ v0.9 已实现 - 结构化 Todo state 管理、注入、提取、CLI 展示。

## 需要保持的项目原则

- 保持 harness 实现显式、可读；不要引入 LangChain、LlamaIndex、AutoGen、CrewAI、Semantic Kernel、SDK tool runner 或 managed agent runtime 来实现核心 loop 行为。
- main loop 应保持极简，只依赖 LoopForge 内部抽象接口和数据结构；不要让具体 provider、SDK 类型、SDK stream chunk 或服务商专属配置泄漏到 main loop。
- 代码注释必须使用中文，并重点解释非显然逻辑、模块边界和 harness 机制。
- 优先按照 `docs/roadmap.md` 中的小阶段渐进实现；每个阶段都应保持可运行、可验证。
- 早期阶段尽量保持依赖最少，只在当前阶段确实需要时再引入库。
- 后续引入文件写入、shell 执行等有副作用能力时，应把它们作为需要权限控制的 harness 功能处理。
