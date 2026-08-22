# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目目的

Warpcode 是一个从零实现的本地编程 Agent Harness。项目刻意避免使用 agent / harness 框架：模型 SDK 可以作为 API 通信层使用，但 agent loop、tool execution、permissions、context management、memory、skills、hooks、subagent orchestration 等核心 harness 能力都应在本仓库中自行实现。

**当前定位：面向程序员用户的代码 agent，主要界面是 VS Code 扩展。** Warpcode 不追求"一个 harness 通吃所有 agent 类型"——这是一个不现实的目标。设计取舍、Core/App 分层、未来演进路径详见 [docs/philosophy.md](docs/philosophy.md)。**写代码前请先读这份哲学文档**，它定义了哪些方向不要走。

当前代码库处于 v1.2.1 阶段，npm 包名 `warpcode`、bin 名 `warpcode`。架构分为三层：交互入口（src/entrypoints/ 下的 tui/、cli/、vscode/ 和 shared/）→ Runtime 契约层（src/runtime/）→ 内核（agent/prompt/memory/working-memory/tools/llm/hooks/subagent 等）。v0.11 建立认知架构组织代码（memory/ 长期记忆、working-memory/ 工作记忆、prompt/ 念头组装），v0.11.5 建立 `src/runtime/` 作为 harness 对外唯一 public API：AgentRuntime 类封装会话生命周期，TypedEventEmitter 提供 17 个 typed 事件（textDelta/toolCall/toolResult/usage/contextTrimmed/todoUpdated/memoryWritten/skillLoaded/skillUnloaded/permissionRequested/turnComplete/turnStarted/turnAborted/statusChanged/error/hookExecuted/modeChanged），CLI/TUI/VSCode 入口订阅同一套事件。核心 harness 能力包含 provider-independent LLM 抽象、OpenAI-compatible provider adapter、JSONL session log、manual tool loop，`read_file` / `list_files` / `glob` / `grep` 四个只读 workspace 工具，`edit_file` / `write_file` 文件编辑工具，在 workspace root 下执行命令的 `bash` 工具，受控网络检索工具 `web_search` / `web_fetch`，`update_todo` 结构化任务状态工具，`write_memory` 双阶段记忆工具，`skill` 技能工具，`run_subagent` 只读子 agent 工具，`enter_plan_mode` / `exit_plan_mode` 模式切换工具，在 ToolExecutor 前统一做权限决策的 PermissionGate（五种模式：default/acceptEdits/plan/bypassPermissions/dontAsk），以及启动时自动加载的项目指令文件（AGENTS.md）支持。`bash` 走 two-phase（prepare → confirm → commit）流程，支持 timeout 和输出截断，非零退出码不视为错误以支撑 verify loop。v0.6.2 起，`bash` 命令经规则分类器归到 `BashRiskLevel`（read_only / test_or_build / workspace_write / network_or_external / dangerous）：PermissionGate 据此差异化处置——dangerous 默认拒绝（bypassPermissions 也不放行），network_or_external 强制确认 / dontAsk 下拒绝；命令通过 `src/shell/` 的 ShellProvider 抽象执行（显式 shell 路径探测、环境变量白名单、超时终止整棵进程树），输出经 secret 脱敏后再回灌。网络检索是可选能力：只有配置 `WARPCODE_WEB_SEARCH_PROVIDER` 才注册 web 工具；`web_search` 通过 search provider 抽象接第三方搜索服务（首发 Tavily），`web_fetch` 把抓回内容视为不可信数据（转文本 → Unicode 净化 → 截断 → 边界包裹）。v0.7 新增会话持久化能力：独立 metadata 文件、`session list` / `session resume` / `session replay` 子命令、启动时"继续上次会话"提示、分层架构重构（cli/agent/persistence 三层职责清晰）。v0.8 新增 Context Manager（现位于 `src/working-memory/`）：在每次调用模型前先估算 token 用量（字符数 ÷ 3 × 1.15 安全系数），超过警戒阈值（context window - 20K 输出预留 - 20K buffer）时按 API round 整组裁剪早期历史；工具结果支持回灌前压缩（头 + 尾 + 省略标记）；LlmMessage 加 id 字段用于按 assistant.message.id 做 API round 分组，保证同一推理链不被拆开；`LlmProvider.getContextWindowSize()` 接口提供内置模型映射 + `WARPCODE_CONTEXT_WINDOW` 环境变量覆盖。v0.9 新增 Todo 任务状态管理（现位于 `src/working-memory/todo/`）：`update_todo` 工具（完全覆盖语义），每次模型调用前把 todo state 作为独立 system 消息注入到最新 user 消息之前（保护 prompt caching），全部完成自动清空，CLI 实时展示复选框进度，session resume 时从消息历史中反向扫描恢复 todo state；可通过 `WARPCODE_DISABLE_TODO=1` 禁用。v0.10 Git Workflow：在 bash 工具之上叠加 git 专项护栏——bash-risk 分类器细化 git/gh 子命令风险等级、read_only bash 命令自动放行、git 高危操作（force push / push 到保护分支 / `git config --global` / `gh pr merge`）硬拒绝、git 破坏性操作（`reset --hard` / `clean -fd`）强制确认，system prompt 加入 git 工作流指引，gh CLI 能力检测与渐进启用。v0.11 Project Instructions + 认知架构重构：建立 `src/memory/`（长期记忆）、`src/working-memory/`（工作记忆）、`src/prompt/`（念头组装）三个顶层目录；将原 context/ 和 todo/ 迁入 working-memory/；新增 prompt/ 模块统一组装 System Prompt（PromptSection + priority 排序）和 ModelInput（assembleModelInput）；新增 memory/instructions/ 模块实现 AGENTS.md 自动发现与加载，支持父目录级联、全局 ~/.warpcode/AGENTS.md、冲突启发式检测、Warpcode 专属覆盖。v0.11.5 Agent Runtime 契约层：新增 `src/runtime/` 作为交互层与内核之间的防火墙，AgentRuntime 类封装 messages 状态、事件分发、权限流程，CLI 层重构为纯 IO 适配器（订阅事件+渲染，不再持有 agent 状态），main.ts 不再直接接触 AppDependencies；未来加 Web/TUI/IDE 入口只需订阅同一套 RuntimeEvents 即可复用所有内核逻辑。v0.12 Auto-Memory：新增 `src/memory/episodic/` 和 `write_memory` two-phase 工具，AI 以 user/feedback/project/reference 四类提议项目本地记忆，必须经用户确认后写入 `.warpcode/memory/`；启动时静态加载，单文件 2KB、总量 32KB，priority=200 注入 system prompt，并提供漂移警告、memoryWritten runtime 事件和 `WARPCODE_DISABLE_MEMORY=1` 开关。v0.13 Skills：新增 `src/memory/skills/` 技能注册表、四个内置技能和 `.warpcode/skills/<name>/SKILL.md` 项目技能；启动时只注入 priority=90 元数据目录，`/skill` 或模型 `skill` 工具激活后注入 priority=300 完整正文；模型加载经过 PermissionGate，并通过每个 model round 刷新静态 system prompt 在同一任务内立即生效。v0.14 Hooks：新增 `src/hooks/` 生命周期扩展点（8 类事件：beforeModelRound/afterModelRound/beforeToolCall/afterToolCall/afterFileWrite/afterCommand/onError/afterUserTurn；before* 可拒绝动作、after* 只观察；配置在 `.warpcode/hooks.json`，首次加载需 hook_trust 信任确认），`WARPCODE_DISABLE_HOOKS=1` 可禁用。v0.15 Read-only Subagent：新增 `src/subagent/` 和 `run_subagent` 工具（只读并行探索、隔离上下文、只回传摘要），主/子 agent 共用 `src/agent/` 的 runAgent ReAct 循环（薄抽象 AgentConfig，见 philosophy.md 的 Agent 抽象节奏约定）。v0.16 TUI 重新设计：`src/entrypoints/tui/` 基于 Ink 的终端界面（chat/tool call/todo/diff 区域、权限模式切换）。v0.16.1 Plan Mode：新增 `enter_plan_mode` / `exit_plan_mode` 工具和 `src/working-memory/plan-mode/`，`plan` 是第五种 PermissionMode（只读），`exit_plan_mode` 提交计划供用户审批，approve 后恢复原模式。v0.17 开源可用版本：`warpcode doctor` 自诊断、preflight 检查、欢迎横幅、多级 `.env` 加载、Windows shell 支持（Git Bash/WSL/PowerShell）、跨平台 CI、OSS 脚手架。v0.18 VS Code 扩展：`src/entrypoints/vscode/` + `vscode/` 目录，侧边栏 chat + 设置页 + 会话历史 + bash 终端集成，是当前主要界面（TUI/CLI 不再主动维护）。v0.19 Turn 生命周期与可中断执行：在 runtime 层建立 turn 状态机（idle/running/waiting_permission/aborting/error）与 `TurnController`，保证单 turn 互斥、runtime 经 `statusChanged` 成为状态唯一真相源（各 UI 只订阅不推导）；`AbortSignal` 全链路穿透到模型流/ToolExecutor/bash/web_fetch/子 agent/命令 hook，用户可经 Stop 按钮或"中断重发"（运行中发消息 = 中断当前 turn 后启动新 turn）中断；中断时修复 transcript 保证每个 tool_use 有配对 tool_result（未执行工具合成 cancelled result），resume/重放后历史对 LLM API 合法；新增 turnStarted/turnAborted/statusChanged 事件与 turn_started/turn_aborted session log 事件。v0.20 Skill Packages：在 v0.13 单文件 SKILL.md 基础上扩展多文件技能包，`SKILL.md` 同目录下支持 `references/`、`templates/`、`examples/`、`scripts/` 四类附属资源；discover 阶段构建不含正文的 SkillManifest（启动索引，单资源 64KB、整包 256KB、单技能 50 文件上限，递归扫描 + Dirent/lstat 拒绝 symlink）；不设独立读取工具，priority=300 段以完整 workspace 相对路径列出 Available resources 清单，模型按需用 `read_file` 读取（read_file 走 workspace 层 resolveSafePath，能读 `.warpcode/` 下文件，不受目录遍历忽略列表影响）；脚本不自动执行，经 `bash` + PermissionGate；priority=90 段标注资源数。v0.21 配置系统重构：把扁平 `.env` + 仅权限 `config.json` 干净替换为三层——`.warpcode/warpcode.jsonc`（JSONC，可提交、无密钥，结构化主配置：provider 注册表 / 模型选择 / agent 绑定 / permissions / features / runtime / webSearch）、`~/.warpcode/auth.json`（0600 独立密钥存储，纯 JSON）、`.env` 降级为密钥兜底 + 环境级标量覆盖通道；合并优先级 catalog 默认 → 全局 jsonc → 项目 jsonc → 环境变量；支持多 provider × 多模型，`provider/model` 引用语法（按第一个 `/` 切分，modelId 可含 `/`），主/子 agent 绑定不同模型（兑现 v0.15 AgentConfig 薄抽象）；内置 provider catalog（openai/openrouter/deepseek/groq/ollama，partial patch 合并），手写 schema 严格拒绝未知字段（错误带 JSON 路径），jsonc-parser 做解析与字段级更新（保留注释）；密钥查找链 provider.env/catalog env → `WARPCODE_API_KEY_<UPPERCASED_ID>` → auth.json，缺凭证惰性失败（启动跳过、用到才报错，给出三种 set-key 路径）；`src/config/` 为内核（types/schema/merge/loader/model-ref/interpolation/init/catalog/auth），所有读写经 `src/runtime/config.ts` facade（initConfigTemplate/getEffectiveConfig/setCredential/unsetCredential/listProviders/validateConfigText/updateConfigField/readConfigText/writeConfigText/isModelConfigured），入口层不得直接 import 内核；新增 `warpcode config init/show/set-key/unset-key` 子命令；VSCode 设置页拆为 Credentials tab（写 auth.json）+ Project config tab（Simple 字段表单 / Advanced JSONC 实时校验）；收拢所有 `WARPCODE_DISABLE_*`/shell/contextWindow/contextDebug 到 `config.features`/`config.runtime`，内核不再直读 `process.env.WARPCODE_*`（仅保留 WARPCODE_DEBUG/FORCE_TUI/EXTRA_INSTRUCTIONS）；旧 `WARPCODE_API_KEY`（无 id）/`config.json` 静默失效、不提供迁移（零存量用户，干净替换）。v1.2.0 项目导航：新增 `src/project-index/` 内核与 `src/runtime/project-navigation.ts` 常驻服务（attach 模型，对齐 mcp/lsp）——`find_file` 模糊文件名查找（fzf 打分 + 位图预检 + 渐进构建 + 3 天半衰期 frecency + mtime 加权，纯内存零持久化；git ls-files 两阶段扫描 + .git/index mtime 5s 轮询 + 30s untracked 保底 + FNV-1a 采样签名跳过重建），`project_overview` 全貌（类型/语言/框架/入口/README/顶层目录/git 分支提交/规模，静态 priority=60 compact 段 + 完整版工具，指纹检查每 user turn 刷新），`lsp_diagnostics` 工具（scope:file 主动同步等待 / scope:workspace 聚合已分析文件快照，severity 过滤）与每轮 `<workspace_diagnostics>` 动态段（LRU 已投递 + 30s 节流 + 500ms 竞速预算，编辑经 onFileWritten invalidate 跳节流），`typeDefinition` op 与 workspaceSymbol 增强（空 query 列全量 + kind/filePath 过滤 + limit），ContentModified(-32801) 退避重试（在 client 内部——那是唯一能看到错误码的地方），grep 大文件流式修复（>200KB 不再整文件跳过）；三个新 feature 开关 `features.projectIndex/projectOverview/lspDiagnostics`（默认 true，`WARPCODE_DISABLE_*` 兜底）在 VSCode 设置页热切换（reloadFromConfig 启停子服务/注册注销工具/重建静态段，不重建 runtime）；`lspDiagnostics` 只控主动查询与 workspace 段，v1.1 编辑后诊断仍由 `lsp` 开关控制。v1.2.1 体验打磨（搜索个性化）：grep rg-hybrid 化——新增 `@vscode/ripgrep` 依赖（+ 6 个平台 optionalDependencies，vsix 经 runtimeDependencies 打包 `dist/bin/rg`，npm 包走 optionalDependencies 平台分流），三级优先级链 `src/tools/grep-engine.ts`（系统 rg → rg-vscode → v1.2.0 纯 JS StreamEngine 兜底，DI seam `pickGrepEngine(deps)` + 测试用 `setEngineForTests`），行截断统一收拢到工具层（`formatMatchLine` + `clipMatchLine`，rg 引擎返回完整行）；结果排序 `src/tools/grep-ranking.ts`（mtime 0.30 / density 0.25 / type 0.15 / frecency 0.30 加权 + 截断提示）；frecency 信号扩展（read_file/edit_file/write_file 权重 1.0、grep 命中 count×0.15 封顶 1.0，在 agent-runtime afterToolCall 统一观察点写入，工具不侵入）；VSCode 活动编辑器 + 最近打开文件上下文（`src/entrypoints/vscode/workspace-activity-state.ts` 纯状态机 + `workspace-activity.ts` VSCode 适配层，runtime 私有 state + `setWorkspaceActivity()` 静默 setter，每轮 `<workspace_activity>` 动态段注入，CLI/TUI 自然降级；输入框上方"活动编辑器"指示器 + 设置页开关 `showActiveEditorIndicator`）；VSCode @-提及补全（`@` 触发 + FileIndex 查询经 `find_file_search`/`find_file_results` postMessage 频道、provider.ts 路由转发 host，键盘 ↑↓/Enter/Tab/Esc + 鼠标选择，IME composing 防误触，CJK 边界支持）；`project_overview` 增强（recentCommits 结构化 shortHash/subject/dateISO、languageRatios 语言占比，不进 compact 段 fingerprint）。

v1.2.2 Reference 跨项目：让 agent 在**当前 workspace** 里能透明访问 workspace 外的 reference 目录（本地路径或 git 仓库）。新增 `src/references/` 顶层内核目录（types/resolve/schema/git-materialize/git-auth/walk/prompt-section/reference-service），`ReferenceService` 长生命周期（启动物化、5 分钟定时 refresh、单失败不阻塞、失败退避 30s 起步封顶 1h、`~/.warpcode/repos/` 缓存保留）；`ReferenceNavigationService` 范式 facade（与 ProjectNavigationService 同形态，runtime barrel 暴露给入口层）；`@<ref>/<path>` 路径语法（reference 路径**必填**前缀，不 fallback workspace）；`workspace.resolvePath` 内部判 `@` 前缀分流 + `setReferenceRoots?`/`getReferenceRoots?` 可选方法（Workspace 接口不破坏）。`FileIndex` 多根（addPaths/removePathsWhere 增量方法）+ `ProjectIndexService.attachReference/detachReference` + `LspManagerOptions.extraRoots` + `LspController.addRoot?/removeRoot?` + `LspClient` initialize 传完整 `workspaceFolders` 数组（multi-root LSP）。**`list_files` / `glob` / `grep` 三个跨根工具新增 `scope` 字段**（`"workspace"` 缺省 / `"all"` / `"reference:<name>"`）——`references/resolve.ts` 的 `parseScope` 解析、`references/walk.ts` 的 `walkReferenceFiles` / `listReferenceFiles` 是新的跨根遍历辅助，grep 跨根时按根独立跑引擎后合并 RawMatch[] 再统一排序。`PermissionGate.checkReferenceViolation` reference 路径写硬 deny（任何 PermissionMode 包括 bypassPermissions 不能放行，双保险：bash-risk 升级 dangerous + 工具层 prepare 阶段再检查）；bash-risk `classifyBashCommand` 加 `allowedExternalRoots` 第二参数；`<available_references>` 静态 prompt 段（priority=70）；`WARPCODE_DISABLE_REFERENCES=1` 环境变量兜底。VSCode 设置页 ReferenceSection 组件（嵌在 FeaturesTab 底部，加/删/刷新/状态徽标）；postMessage 协议 `references_list` / `references_add` / `references_remove` / `references_refresh`；runtime 事件 `referencesChanged` 桥接 ReferenceTab 自动刷新。零新增 npm 依赖（git 走 `child_process.spawn`，flock 自实现）。

## 开发命令

本项目使用 npm 和 Node.js 22+。

- 安装依赖：`npm install`
- 启动 TUI（默认入口）：`npm run dev`（macOS Terminal.app 下 TUI 遇中文 IME 会闪退，自动降级为 CLI）
- 传统 CLI（行模式）：`npm run dev -- cli`
- 运行全部测试（watch 模式）：`npm test`
- 以单次执行模式运行测试：`npm test -- --run`
- 运行单个测试文件：`npm test -- --run test/basic.test.ts`
- 执行类型检查（CLI + VSCode 扩展 + 边界检查）：`npm run typecheck`
- 构建 npm 包（输出到根 `dist/`）：`npm run build`
- 构建 VSCode 扩展（输出到 `vscode/dist/`）：`npm run build:vscode`
- watch 模式构建 VSCode 扩展：`npm run watch:vscode`
- 打 VSCode vsix：`npm run package:vscode`
- 单独跑边界检查：`npm run check:boundaries`

## 构建产物

两个独立的发布物，共享同一份 runtime 代码：

| 产物 | 输出目录 | 构建命令 | 用途 | 维护状态 |
|------|---------|---------|------|---------|
| VSCode 扩展 `warpcode` | `vscode/dist/` | `npm run build:vscode` | vsix / Marketplace，**主要界面** | ✅ 活跃维护 |
| npm 包 `warpcode` | 根 `dist/` | `npm run build` | CLI/TUI，`npm install -g warpcode` | ⚠️ 不再主动维护 |

`vscode/dist/` 由 esbuild 打成两个 bundle（extension.js host + webview.js 前端），不进 git。根 `dist/` 是 tsc 按目录结构输出，也不进 git。两个目录不要混用。

## 本地配置

v0.21 起配置由三部分组成（详见 [docs/configuration.md](docs/configuration.md)）：

1. **`.warpcode/warpcode.jsonc`**（项目级，可提交、无密钥）/ **`~/.warpcode/warpcode.jsonc`**（全局）：JSONC 结构化主配置，承载 providers 注册表、`model`（`provider/model` 引用语法）、agents 模型绑定、permissions、features、runtime、webSearch。
2. **`~/.warpcode/auth.json`**（权限 0600，永不提交）：API 密钥独立存储，用 `warpcode config set-key <id>` 或 VSCode 设置页写入。
3. **`.env`**（项目 + 全局两级）：降级为密钥兜底 + 环境级标量覆盖通道（CI / 临时切模型），不再是主配置。

合并优先级（高 → 低）：环境变量 → 项目 jsonc → 全局 jsonc → 内置 provider catalog；auth.json 独立参与密钥查找，不参与字段合并。配置入口统一为 `src/config/loader.ts` 的 `loadConfig()`；手写 schema 严格拒绝未知字段。快速配置：

```bash
warpcode config init                 # 生成最小 .warpcode/warpcode.jsonc
warpcode config set-key openai       # 交互式写入 auth.json
warpcode config show                 # 查看当前生效配置（密钥打码）
```

约束：

- CLI、main loop、session log 不应直接读取具体模型服务的专属配置，也不直接读 `process.env.WARPCODE_*`；统一消费 bootstrap 传入的 `ResolvedConfig`（仅 `src/config/` 内可读这些变量，入口层 `WARPCODE_DEBUG`/`WARPCODE_FORCE_TUI`/`WARPCODE_EXTRA_INSTRUCTIONS` 例外）。
- `.env` 文件从两个位置加载：当前工作目录 `.env`（项目级，优先级高）+ `~/.warpcode/.env`（全局兜底），在进程极早期合并进 `process.env`；`.env` 已被 `.gitignore` 忽略，不应提交。
- 旧的扁平 `WARPCODE_API_KEY`（无 provider id）/`WARPCODE_BASE_URL`/`WARPCODE_PROVIDER` 和 `.warpcode/config.json` 在 v0.21 静默失效，不提供迁移；密钥改用 auth.json 或 `WARPCODE_API_KEY_<大写 ID>`。

环境变量覆盖（标量，见 [.env.example](.env.example)）：`WARPCODE_MODEL`（临时切模型）、`WARPCODE_API_KEY_<ID>`（按 provider 提供 key）、`WARPCODE_DISABLE_MEMORY/TODO/HOOKS/PROJECT_INSTRUCTIONS=1`（关 feature）、`WARPCODE_CONTEXT_WINDOW`（覆盖 context window）、`WARPCODE_CONTEXT_DEBUG=1`（上下文 debug 日志）、`WARPCODE_SHELL`（auto/bash/git-bash/wsl/powershell）。权限策略写在 warpcode.jsonc 的 `permissions` 段（defaultMode / modes.rules）。网络检索为可选能力，默认关闭：在 jsonc 里设 `features.webSearch:true` 并配置 `webSearch`（key 走 auth.json 或环境变量）才注册 `web_search` / `web_fetch`。

VSCode 扩展与 CLI 共用同一套 runtime config facade（`src/runtime/config.ts`）：Credentials tab 写 auth.json，Project config tab 写字段级 patch（jsonc-parser 保留注释）或高级 JSONC 实时校验，不再以 `~/.warpcode/.env` 为真相源；设置页是独立 UI，不经原生 settings/SecretStorage，详见 [vscode/README.md](vscode/README.md)。

## 架构概览

当前结构（三层架构：交互入口 / Runtime 契约层 / 内核）：

```
┌──────────────────────────────────────────┐
│  交互入口（src/main.ts + src/entrypoints/）│
│  tui/ (Ink) · cli/ (readline) ·          │
│  vscode/ (扩展) · shared/ (UI 适配器)     │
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
│  working-memory / tools / llm /          │
│  hooks / subagent / ...）                 │
└──────────────────────────────────────────┘
```

`src/main.ts` 是程序顶层入口：命令行解析 + 子命令分发（doctor / session / tui / cli），不属于任何交互模式，且自 v0.11.5 起完全不接触内核概念。

### VSCode 入口（`src/entrypoints/vscode/`，v0.18 新增，主要界面）

- `extension.ts`：扩展激活入口，注册 sidebar 和命令
- `webview/provider.ts`：`WebviewViewProvider`，服务 HTML 和消息路由
- `webview/runtime-host.ts`：持有 AgentRuntime，把 runtime 事件桥接成 postMessage
- `webview/components/`：Preact 组件（Chat、ToolCard、SettingsPage/SetupForm、WelcomeMessage、SessionHistoryPage）
- `webview/lib/markdown.ts`：轻量 Markdown 渲染器（无外部依赖）
- `bash-pty.ts`：`Pseudoterminal` 实现，让 bash 工具的输出实时显示在 VSCode 终端面板
- `config.ts`：以 `~/.warpcode/.env` 为唯一配置真相源（与 CLI 共享；读取优先级 process.env > 全局 .env），设置页独立 UI，不动 shell 环境变量和项目级 .env
- `logger.ts` / `ui-settings.ts`：日志通道和外观设置
- 构建产物在 `vscode/dist/`，清单和 README 在 `vscode/`，vsix 打包用 `npm run package:vscode`

### TUI 入口（`src/entrypoints/tui/`，v0.16，不再主动维护）

- `app.tsx`：Ink 应用根组件；`state.ts` / `reducer.ts` 状态管理
- `components/`：Chat / ToolCall / Todo / DiffPreview / PermissionPrompt 等展示组件
- `hooks/`：`use-ui-events`（订阅 runtime 事件）、`use-terminal-size`、`use-caret-anchor`
- `history-loader.ts` / `format.ts`：会话历史加载和消息格式化
- TUI 通过 `src/entrypoints/shared/interaction-port.ts` 和 `ui-adapter.ts` 与 runtime 解耦

### CLI 入口（`src/entrypoints/cli/`）- 纯 IO 适配器（不再主动维护）

- `repl.ts`：`runCliRuntime(runtime)` 订阅 runtime 事件渲染到终端，处理 readline 输入和 /exit、/clear 命令，用 askPermission 应答 permissionRequested 事件。
- `preflight.ts`：启动前快速失败检查（Node 版本、env 配置、shell、目录可写）。
- `doctor.ts`：`warpcode doctor` 自诊断命令。
- `welcome.ts` / `version-util.ts`：首次运行欢迎横幅和版本信息。
- `session/`：session 子命令（parser/list/new/resume/replay/delete/rename）。

### Runtime 层（`src/runtime/`）- harness 对外契约（v0.11.5 新增）
- `types.ts`：RuntimeEvents（对外公开的 17 个事件的 typed map，含 v0.19 的 turnStarted/turnAborted/statusChanged）、CreateRuntimeOptions。
- `typed-emitter.ts`：类型安全的 EventEmitter 包装（on 返回 unsubscribe 函数、支持 once、多播）。
- `agent-runtime.ts`：AgentRuntime 类，封装 messages 状态、事件分发、权限流程、v0.19 turn 状态机（idle/running/waiting_permission/aborting/error）与 `cancelTurn()`。CLI/Web/TUI 等入口通过订阅它的事件获取模型输出、工具调用、todo 更新、权限请求、status 变迁等。
- `turn-controller.ts`（v0.19）：TurnController 封装单次 turn 生命周期（AbortSignal + settled Promise），TurnStatus/TurnOutcome 类型与 RuntimeBusyError/TurnAbortedError。
- `sessions.ts`：会话管理 API 门面（list/resume/replay/delete/rename/clear 等透传，入口层不直接 import persistence/）。
- `bootstrap.ts`：全局依赖组装（组合根），创建 provider、workspace、工具注册表、权限门、工具执行器、加载项目指令、预构建静态 system prompt 等基础设施。runtime 层内部使用，不对外暴露。
- `index.ts`：`createRuntime(options)` 工厂——内部完成 bootstrap + 会话准备 + runtime 构造。
- **架构约束**：`src/entrypoints/` 及未来其他入口只能 import `src/runtime/`，不能直接 import `src/agent/`、`src/session/`、`src/tools/`、`src/llm/` 等内核模块（由 `scripts/check-boundaries.mjs` 强制）。

### Session 层（`src/session/`）- 会话生命周期与状态（runtime 内部使用）
- `manager.ts`：会话管理用例，`prepareNewSession` 新建会话、`prepareResumeSession` 恢复会话上下文、`getAllSessions` / `getLastSession` 查询会话列表。
- `running-session.ts`：运行时会话状态类（todos、usage、turnCount），封装 session log 和 metadata 的写入。
- `state-types.ts`：中立的会话状态类型（SessionState / SessionTodoState 等），供 tools 和 working-memory 引用而不产生循环依赖。

### Agent 核心层（`src/agent/`）- 单轮 agent 主循环（runtime 内部使用）
- `run-agent.ts`：manual agent loop，负责模型调用、tool call 收集、ToolExecutor 执行和 tool_result 回灌；通过 `assembleModelInput()` 统一编排每轮输入。
- `agent-config.ts`：AgentConfig 薄抽象——主 Agent 和子 Agent 共用同一个 ReAct 循环，但可以有不同的模型、工具集、ToolExecutor 和轮数限制（Rule of Three：概念先命名，等有 3 种以上真实形态再升级为厚抽象）。

### Prompt 层（`src/prompt/`）- 念头组装
- `types.ts`：PromptSection、SystemPromptSources、ModelInput 类型定义。
- `system-prompt.ts`：`buildStaticSystemPrompt()` 按 priority 排序组装静态 system prompt（整段会话不变，享受 prompt caching）。
- `assembler.ts`：`assembleModelInput()` 每轮编排上下文裁剪、动态 todo 注入、tools 导出，返回给模型的完整输入。
- `memory-section.ts`：v0.12 记忆段（priority=200 + 漂移教育）。
- `subagent-prompt.ts`：子 Agent 的 system prompt 组装。

### Memory 层（`src/memory/`）- 长期记忆（跨会话稳定，静态注入）
- `instructions/`：项目指令模块（v0.11）。
  - `discover.ts`：按优先级链发现指令文件（AGENTS.md → CLAUDE.md → .cursorrules → 父目录级联 → 全局 → Warpcode 专属）。
  - `load.ts`：读取文件内容、截断到 40KB、拼接 system prompt 段（含冲突仲裁元规则）。
  - `conflict-detect.ts`：启发式二元选择冲突检测（包管理器/测试框架/语言等），用于启动时 warn。
  - `types.ts`：LoadedInstruction、DetectedConflict、LoadedProjectInstructions 类型。
- `episodic/`：v0.12 Auto-Memory，项目本地四分类记忆（user/feedback/project/reference），含发现、加载、写入、frontmatter、索引维护和安全校验。
- `skills/`：v0.13 Skills + v0.20 Skill Packages，包含 SkillRegistry、四个 bundled skills、项目 `.warpcode/skills/<name>/SKILL.md` 安全发现，以及按任务激活/卸载；v0.20 新增 `project/manifest.ts`（资源清单类型与常量）、`project/validate.ts` 的 `scanSkillResources`（启动时递归扫描四类资源目录、构建不含正文的 manifest 作为 priority=300 段索引）；附属资源正文不设独立工具，模型按需用 `read_file` 读取（路径以完整 workspace 相对路径展示）。
- `types.ts`：LoadedMemory 等共享类型。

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
- `plan-mode/`：v0.16.1 Plan Mode 状态注入（`inject.ts`），Plan 模式只读约束由 PermissionGate 的 `plan` 模式落实。
- `index.ts`：`WorkingMemoryAccess` 统一接口，assembler 调用它完成裁剪和动态注入。

### Hooks 层（`src/hooks/`）- 生命周期扩展点（v0.14）
- `types.ts`：HookEvent 等共享数据模型。支持 8 类生命周期事件：`beforeModelRound` / `afterModelRound` / `beforeToolCall` / `afterToolCall` / `afterFileWrite` / `afterCommand` / `onError` / `afterUserTurn`；`before*` 可拒绝动作（rejecting），`after*` 只观察（observing）。
- `registry.ts`：HookRegistry 注册与匹配（command / callback 两种 Hook，matcher 按工具名过滤）。
- `executor.ts`：在生命周期边界执行 hooks（command 经 ShellProvider 执行、超时、stdout/stderr 脱敏预览），结果写入 session JSONL 审计日志。
- `config.ts`：从 `.warpcode/hooks.json` 加载配置；`WARPCODE_DISABLE_HOOKS=1` 禁用。
- 首次加载项目 hooks 需用户信任确认（`hook_trust` 权限提示）；每个 hook 执行完成后触发 `hookExecuted` runtime 事件，供 UI 观察。

### Subagent 层（`src/subagent/`）- 只读子 Agent（v0.15）
- `run-subagent.ts`：`runSubagent()` 只读探索循环，隔离上下文，只回传摘要。
- `tool-filter.ts`：子 Agent 工具白名单（只允许 read/list/glob/grep）。
- `result-summary.ts`：把子 Agent 的探索过程压缩为结构化摘要。
- `config.ts` / `types.ts`：SubagentConfig 和类型定义。
- `src/tools/subagent-tool.ts`：`run_subagent` 工具实现（主 Agent 通过它并行派发多个只读子 Agent，经 PermissionGate 确认）。

### Persistence 层（`src/persistence/`）- 纯数据读写
- `session-log.ts`：定义 `SessionLogEvent`，写入 `.warpcode/sessions/*.jsonl`。生命周期事件不是 `LlmMessage`，只有 `message` 事件携带 `message: LlmMessage`。**注意：v0.7 起移除了 `session_end` 事件**。
- `session-metadata.ts`：会话元数据读写，包含 provider、model、name、createdAt、lastActiveAt、turnCount 等，每个会话独立 `.meta.json` 文件；另提供 list/rename/delete/clear 管理函数。
- `session-reader.ts`：JSONL 解析、坏行跳过、上下文重建（只提取 message 事件）。

### 基础设施层（身体/感知/神经通路）
- `src/config/env.ts`：环境变量读取。
- `src/llm/`：LLM provider 抽象、OpenAI-compatible adapter、context window 映射、message id 生成。
- `src/tools/`：工具类型、注册表、执行器、各工具实现（含 bash-risk 分类器、bash-prompt、gh-detect、secret-redaction、diff、limits、read-tracker）。
- `src/shell/`：ShellProvider 抽象和实现（bash、git-bash、wsl、powershell + 路径转换 + 进程树终止）。
- `src/web/`：SearchProvider 抽象和实现（首发 Tavily）。
- `src/permissions/`：PermissionGate、权限策略（default/acceptEdits/plan/bypassPermissions/dontAsk 五种模式）、配置读取。
- `src/workspace/`：工作区根目录管理、路径安全、默认忽略目录列表（不解析 .gitignore）。
- `src/project-index/`：v1.2 项目导航内核（纯内存、零新依赖、不持久化、不用 chokidar/fs.watch）——`file-index/`（fzf 打分 FileIndex + TopK + FNV-1a 采样签名 + 渐进构建）、`frecency.ts`（3 天半衰期 + tanh 归一化）、`git-runner.ts`（ShellProvider spawn 的只读 git）、`scanner.ts`（git ls-files 两阶段 + walkFiles 兜底）、`project-index-service.ts`（5s 轮询 .git/index mtime + 30s untracked 保底扫描 + 后台 mtime 缓存）、`overview/`（ProjectOverviewService + detect + fingerprint）、`diagnostics/`（lsp-retry 纯逻辑 + WorkspaceDiagnosticsInjector）。
- `src/utils/`：产品元信息（`src/version.ts` 读 package.json 版本）、基础错误类型。

### 文档
- `docs/roadmap.md`：长期渐进式产品路线图（v0.14~v1.2.0 已完成）。
- `docs/philosophy.md`：设计哲学（写代码前必读）。
- `docs/architecture.md`：架构总览（含认知架构隐喻）。
- `docs/architecture/`：分主题设计文档（data-modeling、entry-interaction-layer、permission-harness、shell-execution、tool-surface）。
- `docs/stages/`：各版本的详细实现规格（v0.0 ~ v0.20）。
- `docs/incidents/`：事故复盘（如 TUI IME 闪退）。
- `docs/prompt-architecture.md`：Prompt 组装架构。
- 用户文档：quickstart、configuration、usage、security、faq、troubleshooting、vscode-publishing。

根据 roadmap 规划和认知架构隐喻，模块边界如下：

- `src/runtime/`：✅ v0.11.5 建立 - harness 对外契约层；bootstrap（组合根）、agent-runtime（会话+事件分发）、createRuntime 工厂、sessions 门面。
- `src/session/`：✅ v0.11.5 独立为顶层 - 会话生命周期、持久化恢复、状态类。
- `src/agent/`：✅ - agent loop（单轮推理主循环）、AgentConfig 薄抽象（主/子 agent 共用）。
- `src/tools/`：✅ - tool definitions、registry、executor 和 permission 集成（身体/感知）。
- `src/workspace/`：✅ - workspace root 管理、path safety 和文件访问边界。
- `src/shell/`、`src/web/`：✅ - 命令执行和网络检索（感知器官）。
- `src/permissions/`：✅ - 权限门控（内分泌/状态调节）。
- `src/memory/`：✅ v0.13 扩展 - 长期记忆根目录；instructions（AGENTS.md 自动加载）、episodic（AI 提议、用户确认的项目本地记忆）和 skills（两层渐进披露、内置/项目技能、按需激活）已实现。
- `src/working-memory/`：✅ v0.11 建立 - 工作记忆根目录；context（消息裁剪）、todo（任务追踪）已迁入；plan-mode（v0.16.1 计划注入）已加入。
- `src/prompt/`：✅ v0.11 建立 - 念头组装；system-prompt 按 priority 排序静态段；assembler 编排每轮完整 ModelInput。
- `src/hooks/`：✅ v0.14 建立 - 生命周期扩展点。
- `src/subagent/`：✅ v0.15 建立 - 只读子 Agent（并行探索、隔离上下文、摘要回传）。
- `src/project-index/`：✅ v1.2.0 建立 - 项目导航内核（FileIndex/frecency/overview/diagnostics）；经 `src/runtime/project-navigation.ts` 常驻服务对外，入口层不得直接 import。

## 需要保持的项目原则

- 保持 harness 实现显式、可读；不要引入 LangChain、LlamaIndex、AutoGen、CrewAI、Semantic Kernel、SDK tool runner 或 managed agent runtime 来实现核心 loop 行为。
- main loop 应保持极简，只依赖 Warpcode 内部抽象接口和数据结构；不要让具体 provider、SDK 类型、SDK stream chunk 或服务商专属配置泄漏到 main loop。
- 代码注释必须使用中文，并重点解释非显然逻辑、模块边界和 harness 机制。
- 优先按照 `docs/roadmap.md` 中的小阶段渐进实现；每个阶段都应保持可运行、可验证。
- 早期阶段尽量保持依赖最少，只在当前阶段确实需要时再引入库。
- 后续引入文件写入、shell 执行等有副作用能力时，应把它们作为需要权限控制的 harness 功能处理。
- 入口层（entrypoints/）只能依赖 runtime/，边界由 `npm run check:boundaries` 强制；不要在入口层直接 import 内核模块。
- VSCode 扩展是主要界面，CLI/TUI 不再主动维护——新功能优先在 VSCode 扩展里提供。

遵守上述项目约定。如果用户要求与项目约定冲突，提醒用户并按用户指示执行。
