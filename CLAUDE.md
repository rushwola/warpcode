# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目目的

AgentLoom 是一个从零实现的本地编程 Agent Harness。项目刻意避免使用 agent / harness 框架：模型 SDK 可以作为 API 通信层使用，但 agent loop、tool execution、permissions、context management、memory、skills、hooks、subagent orchestration 等核心 harness 能力都应在本仓库中自行实现。

**当前定位：面向程序员用户的代码 agent**。AgentLoom 不追求"一个 harness 通吃所有 agent 类型"——这是一个不现实的目标。设计取舍、Core/App 分层、未来演进路径详见 [docs/philosophy.md](docs/philosophy.md)。**写代码前请先读这份哲学文档**，它定义了哪些方向不要走。

当前代码库处于 v0.17 beta 阶段，npm 包名 `agent-loom`、bin 名 `loom`。架构分为三层：交互入口（src/entrypoints/ 下的 tui/ 和 cli/）→ Runtime 契约层（src/runtime/）→ 内核（agent/prompt/memory/working-memory/tools/llm 等）。v0.11 建立认知架构组织代码（memory/ 长期记忆、working-memory/ 工作记忆、prompt/ 念头组装），v0.11.5 建立 `src/runtime/` 作为 harness 对外唯一 public API：AgentRuntime 类封装会话生命周期，TypedEventEmitter 提供 12 个 typed 事件（textDelta/toolCall/toolResult/usage/contextTrimmed/todoUpdated/memoryWritten/skillLoaded/skillUnloaded/permissionRequested/turnComplete/error），CLI 变成纯 IO 适配器，未来 Web/TUI/IDE 入口订阅同一套事件即可。核心 harness 能力包含 provider-independent LLM 抽象、OpenAI-compatible provider adapter、JSONL session log、manual tool loop，`read_file` / `list_files` / `glob` / `grep` 四个只读 workspace 工具，`edit_file` / `write_file` 文件编辑工具，在 workspace root 下执行命令的 `bash` 工具，受控网络检索工具 `web_search` / `web_fetch`，`update_todo` 结构化任务状态工具，在 ToolExecutor 前统一做权限决策的 PermissionGate，以及启动时自动加载的项目指令文件（AGENTS.md）支持。`bash` 走 two-phase（prepare → confirm → commit）流程，支持 timeout 和输出截断，非零退出码不视为错误以支撑 verify loop。v0.6.2 起，`bash` 命令经规则分类器归到 `BashRiskLevel`（read_only / test_or_build / workspace_write / network_or_external / dangerous）：PermissionGate 据此差异化处置——dangerous 默认拒绝（bypassPermissions 也不放行），network_or_external 强制确认 / dontAsk 下拒绝；命令通过 `src/shell/` 的 ShellProvider 抽象执行（显式 shell 路径探测、环境变量白名单、超时终止整棵进程树），输出经 secret 脱敏后再回灌。网络检索是可选能力：只有配置 `AGENT_LOOM_WEB_SEARCH_PROVIDER` 才注册 web 工具；`web_search` 通过 search provider 抽象接第三方搜索服务（首发 Tavily），`web_fetch` 把抓回内容视为不可信数据（转文本 → Unicode 净化 → 截断 → 边界包裹）。v0.7 新增会话持久化能力：独立 metadata 文件、`session list` / `session resume` / `session replay` 子命令、启动时"继续上次会话"提示、分层架构重构（cli/agent/persistence 三层职责清晰）。v0.8 新增 Context Manager（现位于 `src/working-memory/`）：在每次调用模型前先估算 token 用量（字符数 ÷ 3 × 1.15 安全系数），超过警戒阈值（context window - 20K 输出预留 - 20K buffer）时按 API round 整组裁剪早期历史；工具结果支持回灌前压缩（头 + 尾 + 省略标记）；LlmMessage 加 id 字段用于按 assistant.message.id 做 API round 分组，保证同一推理链不被拆开；`LlmProvider.getContextWindowSize()` 接口提供内置模型映射 + `AGENT_LOOM_CONTEXT_WINDOW` 环境变量覆盖。v0.9 新增 Todo 任务状态管理（现位于 `src/working-memory/todo/`）：`update_todo` 工具（完全覆盖语义），每次模型调用前把 todo state 作为独立 system 消息注入到最新 user 消息之前（保护 prompt caching），全部完成自动清空，CLI 实时展示复选框进度，session resume 时从消息历史中反向扫描恢复 todo state；可通过 `AGENT_LOOM_DISABLE_TODO=1` 禁用。v0.10 Git Workflow：在 bash 工具之上叠加 git 专项护栏——bash-risk 分类器细化 git/gh 子命令风险等级、read_only bash 命令自动放行、git 高危操作（force push / push 到保护分支 / `git config --global` / `gh pr merge`）硬拒绝、git 破坏性操作（`reset --hard` / `clean -fd`）强制确认，system prompt 加入 git 工作流指引，gh CLI 能力检测与渐进启用。v0.11 Project Instructions + 认知架构重构：建立 `src/memory/`（长期记忆）、`src/working-memory/`（工作记忆）、`src/prompt/`（念头组装）三个顶层目录；将原 context/ 和 todo/ 迁入 working-memory/；新增 prompt/ 模块统一组装 System Prompt（PromptSection + priority 排序）和 ModelInput（assembleModelInput）；新增 memory/instructions/ 模块实现 AGENTS.md 自动发现与加载，支持父目录级联、全局 ~/.agentloom/AGENTS.md、冲突启发式检测、AgentLoom 专属覆盖。v0.11.5 Agent Runtime 契约层：新增 `src/runtime/` 作为交互层与内核之间的防火墙，AgentRuntime 类封装 messages 状态、事件分发、权限流程，CLI 层重构为纯 IO 适配器（订阅事件+渲染，不再持有 agent 状态），main.ts 不再直接接触 AppDependencies；未来加 Web/TUI/IDE 入口只需订阅同一套 RuntimeEvents 即可复用所有内核逻辑。v0.12 Auto-Memory：新增 `src/memory/episodic/` 和 `write_memory` two-phase 工具，AI 以 user/feedback/project/reference 四类提议项目本地记忆，必须经用户确认后写入 `.agentloom/memory/`；启动时静态加载，单文件 2KB、总量 32KB，priority=200 注入 system prompt，并提供漂移警告、memoryWritten runtime 事件和 `AGENT_LOOM_DISABLE_MEMORY=1` 开关。v0.13 Skills：新增 `src/memory/skills/` 技能注册表、四个内置技能和 `.agentloom/skills/<name>/SKILL.md` 项目技能；启动时只注入 priority=90 元数据目录，`/skill` 或模型 `skill` 工具激活后注入 priority=300 完整正文；模型加载经过 PermissionGate，并通过每个 model round 刷新静态 system prompt 在同一任务内立即生效。下一阶段是 v0.14 Hooks（生命周期扩展点）。

## 开发命令

本项目使用 npm 和 Node.js 22+。

- 安装依赖：`npm install`
- 启动 CLI：`npm run dev`
- 运行全部测试（watch 模式）：`npm test`
- 以单次执行模式运行测试：`npm test -- --run`
- 运行单个测试文件：`npm test -- --run test/basic.test.ts`
- 执行类型检查（CLI + VSCode 扩展）：`npm run typecheck`
- 构建 npm 包（输出到根 `dist/`）：`npm run build`
- 构建 VSCode 扩展（输出到 `vscode/dist/`）：`npm run build:vscode`
- watch 模式构建 VSCode 扩展：`npm run watch:vscode`
- 打 VSCode vsix：`npm run package:vscode`

## 构建产物

两个独立的发布物，共享同一份 runtime 代码：

| 产物 | 输出目录 | 构建命令 | 用途 |
|------|---------|---------|------|
| npm 包 `warpcode` | 根 `dist/` | `npm run build` | CLI/TUI，`npm publish` 发布 |
| VSCode 扩展 | `vscode/dist/` | `npm run build:vscode` | vsix，Marketplace 发布 |

`vscode/dist/` 由 esbuild 打成两个 bundle（extension.js host + webview.js 前端），不进 git。根 `dist/` 是 tsc 按目录结构输出，也不进 git。两个目录不要混用。

## 本地配置

当前版本使用 OpenAI-compatible provider adapter。运行 `npm run dev` 前，需要提供 `.env` 配置。

可从 [.env.example](.env.example) 复制：

```env
WARPCODE_PROVIDER=openai-compatible
WARPCODE_API_KEY=<api-key>
WARPCODE_MODEL=<model-name>
WARPCODE_BASE_URL=<openai-compatible-base-url>
```

约束：

- CLI、main loop、session log 不应直接读取具体模型服务的专属配置。
- 配置层统一读取 `WARPCODE_*`，provider adapter 负责映射到 SDK 参数。
- `.env` 已被 `.gitignore` 忽略，不应提交。

网络检索为可选能力，默认不启用。如需启用，额外配置（详见 [.env.example](.env.example)）：

```env
WARPCODE_WEB_SEARCH_PROVIDER=tavily
WARPCODE_WEB_SEARCH_API_KEY=<api-key>
WARPCODE_WEB_SEARCH_BASE_URL=<custom-endpoint>
```

不配置 `WARPCODE_WEB_SEARCH_PROVIDER` 时，`web_search` / `web_fetch` 工具不注册，模型无法调用。

VSCode 扩展的配置通过 VSCode settings + SecretStorage，不读 `.env`（详见 [vscode/README.md](vscode/README.md)）。

## 架构概览

当前结构（三层架构：交互层 / Runtime 契约层 / 内核）：

```
┌──────────────────────────────────────────┐
│  交互入口（src/entrypoints/）              │
│  tui/ (Ink) · cli/ (readline) · vscode/  │
│  只依赖 src/runtime/，不直接 import 内核   │
└─────────────────┬────────────────────────┘
                  ↓ createRuntime() + 事件订阅
┌──────────────────────────────────────────┐
│  Runtime 契约层（src/runtime/）            │
│  harness 对外唯一 public API              │
│  AgentRuntime 类 + TypedEventEmitter      │
└─────────────────┬────────────────────────┘
                  ↓ 内部使用（不对外暴露）
┌──────────────────────────────────────────┐
│  内核（agent / prompt / memory /          │
│  working-memory / tools / llm / ...）    │
└──────────────────────────────────────────┘
```

### VSCode 入口（`src/entrypoints/vscode/`，v0.18 新增）

- `extension.ts`：扩展激活入口，注册 sidebar 和命令
- `webview/provider.ts`：`WebviewViewProvider`，服务 HTML 和消息路由
- `webview/runtime-host.ts`：持有 AgentRuntime，把 runtime 事件桥接成 postMessage
- `webview/components/`：Preact 组件（Chat、ToolCard、PermissionPrompt、SetupForm）
- `webview/lib/markdown.ts`：轻量 Markdown 渲染器（无外部依赖）
- `bash-pty.ts`：`Pseudoterminal` 实现，让 bash 工具的输出实时显示在 VSCode 终端面板
- `config.ts`：读 VSCode settings + SecretStorage，映射到 `process.env.WARPCODE_*`
- 构建产物在 `vscode/dist/`，清单和 README 在 `vscode/`，vsix 打包用 `npm run package:vscode`

### Runtime 层（`src/runtime/`）- harness 对外契约（v0.11.5 新增）
- `types.ts`：RuntimeEvents（对外公开的 12 个事件的 typed map）、CreateRuntimeOptions。
- `typed-emitter.ts`：类型安全的 EventEmitter 包装（on 返回 unsubscribe 函数、支持 once、多播）。
- `agent-runtime.ts`：AgentRuntime 类，封装 messages 状态、事件分发、权限流程。CLI/Web/TUI 等入口通过订阅它的事件获取模型输出、工具调用、todo 更新、权限请求等。
- `bootstrap.ts`：全局依赖组装（组合根），创建 provider、workspace、工具注册表、权限门、工具执行器、加载项目指令、预构建静态 system prompt 等基础设施。runtime 层内部使用，不对外暴露。
- `index.ts`：`createRuntime(options)` 工厂——内部完成 bootstrap + 会话准备 + runtime 构造。
- **架构约束**：`src/cli/` 及未来其他入口只能 import `src/runtime/`，不能直接 import `src/agent/`、`src/session/`、`src/tools/`、`src/llm/` 等内核模块。

### CLI 层（`src/cli/`）- 纯 IO 适配器
- `main.ts`：CLI 入口，解析参数、分发子命令。不接触 AppDependencies 等内核概念。
- `repl.ts`：`runCliRuntime(runtime)` 订阅 runtime 事件渲染到终端，处理 readline 输入和 /exit、/clear 命令，用 askPermission 应答 permissionRequested 事件。
- `session/parser.ts`：session 子命令解析器。
- `session/list.ts`：会话列表格式化展示。
- `session/replay.ts`：会话回放只读展示。
- `session/new.ts`、`session/resume.ts`：调用 `createRuntime()` + `runCliRuntime()`，不再接触内核概念。

### Session 层（`src/session/`）- 会话生命周期与状态（runtime 内部使用）
- `manager.ts`：会话管理用例，`prepareNewSession` 新建会话、`prepareResumeSession` 恢复会话上下文、`getAllSessions` / `getLastSession` 查询会话列表。
- `running-session.ts`：运行时会话状态类（todos、usage、turnCount），封装 session log 和 metadata 的写入。
- `state-types.ts`：中立的会话状态类型（SessionState / SessionTodoState 等），供 tools 和 working-memory 引用而不产生循环依赖。

### Agent 核心层（`src/agent/`）- 单轮 agent 主循环（runtime 内部使用）
- `run-agent.ts`：manual agent loop，负责模型调用、tool call 收集、ToolExecutor 执行和 tool_result 回灌；通过 `assembleModelInput()` 统一编排每轮输入。

### Prompt 层（`src/prompt/`）- 念头组装
- `types.ts`：PromptSection、SystemPromptSources、ModelInput 类型定义。
- `system-prompt.ts`：`buildStaticSystemPrompt()` 按 priority 排序组装静态 system prompt（整段会话不变，享受 prompt caching）。
- `assembler.ts`：`assembleModelInput()` 每轮编排上下文裁剪、动态 todo 注入、tools 导出，返回给模型的完整输入。

### Memory 层（`src/memory/`）- 长期记忆（跨会话稳定，静态注入）
- `instructions/`：项目指令模块（v0.11）。
  - `discover.ts`：按优先级链发现指令文件（AGENTS.md → CLAUDE.md → .cursorrules → 父目录级联 → 全局 → AgentLoom 专属）。
  - `load.ts`：读取文件内容、截断到 40KB、拼接 system prompt 段（含冲突仲裁元规则）。
  - `conflict-detect.ts`：启发式二元选择冲突检测（包管理器/测试框架/语言等），用于启动时 warn。
  - `types.ts`：LoadedInstruction、DetectedConflict、LoadedProjectInstructions 类型。
- `episodic/`：v0.12 Auto-Memory，项目本地四分类记忆（user/feedback/project/reference），含发现、加载、写入、frontmatter、索引维护和安全校验。
- `skills/`：v0.13 Skills，包含 SkillRegistry、四个 bundled skills、项目 `.agentloom/skills/<name>/SKILL.md` 安全发现，以及按任务激活/卸载。

### Working Memory 层（`src/working-memory/`）- 工作记忆（每轮变化，动态注入）
- `context.ts`：`prepareForInference()` 主入口（原 context/index.ts），每次调用模型前做 token 估算和裁剪。
- `token-estimate.ts`：字符数估算 token 用量（÷3 × 1.15）。
- `group-by-api-round.ts`：按 assistant.message.id 边界做 API round 分组。
- `trimmer.ts`：早期消息裁剪、工具结果压缩（头 + 尾 + 省略标记）。
- `todo/`：Todo 任务状态管理（原 src/todo/）。
  - `types.ts`：TodoItem / TodoStatus / TodoSessionState 类型定义。
  - `tool.ts`：`update_todo` 工具实现（完全覆盖语义）。
  - `prompt.ts`：工具描述和使用教育文案（引导模型何时用）。
  - `inject.ts`：`injectTodoState()` 把当前 todos 作为独立 system 消息动态注入。
  - `extract.ts`：`extractTodosFromMessages()` 从消息历史反向扫描恢复 todo state。

### Persistence 层（`src/persistence/`）- 纯数据读写
- `session-log.ts`：定义 `SessionLogEvent`，写入 `.agentloom/sessions/*.jsonl`。生命周期事件不是 `LlmMessage`，只有 `message` 事件携带 `message: LlmMessage`。**注意：v0.7 起移除了 `session_end` 事件**。
- `session-metadata.ts`：会话元数据读写，包含 provider、model、name、createdAt、lastActiveAt、turnCount 等，每个会话独立 `.meta.json` 文件。
- `session-reader.ts`：JSONL 解析、坏行跳过、上下文重建（只提取 message 事件）。

### 基础设施层（身体/感知/神经通路）
- `src/config/env.ts`：环境变量读取。
- `src/llm/`：LLM provider 抽象、OpenAI-compatible adapter、context window 映射、message id 生成。
- `src/tools/`：工具类型、注册表、执行器、各工具实现。
- `src/shell/`：ShellProvider 抽象和实现。
- `src/web/`：SearchProvider 抽象和实现。
- `src/permissions/`：PermissionGate、权限策略、配置读取。
- `src/workspace/`：工作区根目录管理、路径安全。
- `src/utils/`：产品元信息、基础错误类型。

### 文档
- `docs/roadmap.md`：长期渐进式产品路线图。
- `docs/philosophy.md`：设计哲学（写代码前必读）。
- `docs/architecture.md`：架构总览（含认知架构隐喻）。
- `docs/stages/v0.11-project-instructions.md`：v0.11 Project Instructions 实现指导和验收标准。

根据 roadmap 规划和认知架构隐喻，模块边界如下：

- `src/runtime/`：✅ v0.11.5 建立 - harness 对外契约层；bootstrap（组合根）、agent-runtime（会话+事件分发）、createRuntime 工厂。
- `src/session/`：✅ v0.11.5 独立为顶层 - 会话生命周期、持久化恢复、状态类。
- `src/agent/`：agent loop（单轮推理主循环）、message handling、stop reason。
- `src/tools/`：tool definitions、registry、executor 和 permission 集成（身体/感知）。
- `src/workspace/`：workspace root 管理、path safety 和文件访问边界。
- `src/shell/`、`src/web/`：命令执行和网络检索（感知器官）。
- `src/permissions/`：权限门控（内分泌/状态调节）。
- `src/memory/`：✅ v0.13 扩展 - 长期记忆根目录；instructions（AGENTS.md 自动加载）、episodic（AI 提议、用户确认的项目本地记忆）和 skills（两层渐进披露、内置/项目技能、按需激活）已实现。
- `src/working-memory/`：✅ v0.11 建立 - 工作记忆根目录；context（消息裁剪）和 todo（任务追踪）已迁入；后续加入 plan（计划模式 v0.15.1）。
- `src/prompt/`：✅ v0.11 建立 - 念头组装；system-prompt 按 priority 排序静态段；assembler 编排每轮完整 ModelInput。

## 需要保持的项目原则

- 保持 harness 实现显式、可读；不要引入 LangChain、LlamaIndex、AutoGen、CrewAI、Semantic Kernel、SDK tool runner 或 managed agent runtime 来实现核心 loop 行为。
- main loop 应保持极简，只依赖 AgentLoom 内部抽象接口和数据结构；不要让具体 provider、SDK 类型、SDK stream chunk 或服务商专属配置泄漏到 main loop。
- 代码注释必须使用中文，并重点解释非显然逻辑、模块边界和 harness 机制。
- 优先按照 `docs/roadmap.md` 中的小阶段渐进实现；每个阶段都应保持可运行、可验证。
- 早期阶段尽量保持依赖最少，只在当前阶段确实需要时再引入库。
- 后续引入文件写入、shell 执行等有副作用能力时，应把它们作为需要权限控制的 harness 功能处理。
