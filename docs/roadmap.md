> 对应版本：v1.2.0 项目导航已完成（v1.0 MCP / v1.1 LSP / v1.1.1 配置页统一均已落地）

# Warpcode 产品迭代规划

Warpcode 采用渐近式迭代路线：每一阶段只解决一个核心问题，每一阶段都能运行、验证，并帮助实现者学习一个 agent harness 的关键概念。

本路线图的目标不是尽快堆功能，而是按照 coding agent harness 的认知路径，逐步把一个从零实现的本地编程 Agent 产品搭建出来。

## 如何阅读本文档

- **本文档（roadmap.md）**是全局导航：版本总览、阶段目标、核心范围、学习重点、验收要点。
- **`docs/stages/v0.x-*.md`** 是每个已规划/已完成版本的**详细实现规格**：设计决策、代码示例、文件结构、测试计划、验收场景。当你准备实现某个版本时，再去读对应的 stages 文档。
- **`docs/philosophy.md`** 是设计哲学和核心价值取舍，所有版本的设计都应服从它。
- **`docs/architecture.md`** 是当前架构总览。

## 总体原则

1. **先跑通闭环，再增强体验**
2. **先实现最小机制，再做工程抽象**
3. **先单 agent，再 subagent**
4. **先本地 CLI，再 TUI / IDE**
5. **先人工确认，再自动化**
6. **先 JSONL / 文件存储，再数据库**
7. **先支持一个模型 provider，再考虑多 provider**
8. **每个版本都要能被真实使用和验证**
9. **借鉴成熟 harness 的设计思想，但不复制其复杂度**

## 架构参考

核心数据结构设计应遵循 [数据模型设计原则](architecture/data-modeling.md)（LlmMessage、stream event、tool、permission、workspace、session log、context、UI event 等的分层设计）。

入口交互层设计应遵循 [入口交互层设计原则](architecture/entry-interaction-layer.md)（CLI/TUI/Web/SDK/IDE 如何通过 `InteractionPort` / `UiEvent` 与 harness runtime 解耦）。

跨平台命令执行设计应遵循 [跨平台命令执行设计原则](architecture/shell-execution.md)（bash/命令执行如何处理 macOS/Linux/Windows 的 shell 语法、路径和编码差异）。

## 版本总览

### v0.x 核心迭代（按顺序）

| 版本 | 名称 | 状态 | 一句话描述 | 详细文档 |
|------|------|------|-----------|---------|
| v0.0 | 项目初始化 | ✅ 完成 | 确立项目边界，最小工程骨架 | [stages/v0.0](stages/v0.0-project-bootstrap.md) |
| v0.1 | Chat Runtime | ✅ 完成 | 最小模型通信，流式对话 CLI | [stages/v0.1](stages/v0.1-chat-runtime.md) |
| v0.2 | Manual Tool Loop | ✅ 完成 | 手写工具调用循环（最核心的 harness 机制） | [stages/v0.2](stages/v0.2-manual-tool-loop.md) |
| v0.3 | Workspace Read Agent | ✅ 完成 | 只读代码理解能力（read_file/list_files/glob/grep） | [stages/v0.3](stages/v0.3-workspace-read-agent.md) |
| v0.3.1 | Provider Cleanup | ✅ 完成 | 收敛模型创建入口到工厂函数 | — |
| v0.4 | File Edit Agent | ✅ 完成 | 最小代码修改能力（edit_file/write_file + diff preview） | [stages/v0.4](stages/v0.4-file-edit-agent.md) |
| v0.5 | Permission Harness | ✅ 完成 | 权限系统（allow/confirm/deny + two-phase prepare→commit） | [stages/v0.5](stages/v0.5-permission-harness.md) |
| v0.6 | Bash & Test Runner | ✅ 完成 | 命令执行与 verify loop（bash + timeout + 输出截断） | [stages/v0.6](stages/v0.6-bash-test-runner.md) |
| v0.6.1 | Web Search & Fetch | ✅ 完成 | 受控网络检索（web_search/web_fetch，可选能力） | [stages/v0.6.1](stages/v0.6.1-web-search-fetch.md) |
| v0.6.2 | Bash Safety Hardening | ✅ 完成 | 命令安全增强（五级风险分类 + ShellProvider + secret 脱敏） | [stages/v0.6.2](stages/v0.6.2-bash-safety-hardening.md) |
| v0.7 | Session Persistence | ✅ 完成 | 会话持久化与恢复（JSONL + resume + replay + crash recovery） | [stages/v0.7](stages/v0.7-session-persistence.md) |
| v0.8 | Context Manager | ✅ 完成 | 上下文管理（token 估算 + API round 分组裁剪 + 工具结果压缩） | [stages/v0.8](stages/v0.8-context-manager.md) |
| v0.9 | Plan & Todo | ✅ 完成 | 结构化任务状态管理（update_todo + 注入 + CLI 展示 + 恢复） | [stages/v0.9](stages/v0.9-plan-and-todo.md) |
| v0.10 | Git Workflow | ✅ 完成 | Git 提交推送工作流（只读自动放行 + git 专项护栏 + gh 能力检测） | [stages/v0.10](stages/v0.10-git-workflow.md) |
| v0.11 | Project Instructions | ✅ 完成 | 项目指令文件（启动时自动加载 AGENTS.md，兼容 CLAUDE.md/.cursorrules）+ 认知架构目录重构 | [stages/v0.11](stages/v0.11-project-instructions.md) |
| v0.11.5 | Agent Runtime | ✅ 完成 | Harness 对外契约层（AgentRuntime 类 + 14 个 typed 事件，含 v0.12 memoryWritten、v0.13 skillLoaded/skillUnloaded、v0.14 hookExecuted、v0.16.1 modeChanged），入口变纯 IO 适配器，为 Web/TUI/IDE 入口打基础 | — |
| v0.12 | Auto-Memory | ✅ 完成 | AI 自主记忆（项目本地四分类、write_memory 强制确认、静态加载 + 漂移警告） | [stages/v0.12](stages/v0.12-auto-memory.md) |
| v0.13 | Skills | ✅ 完成 | 任务技能机制（两层渐进披露、内置/项目技能、CLI 与模型按需加载） | [stages/v0.13](stages/v0.13-skills.md) |
| v0.14 | Hooks | ✅ 完成 | 生命周期扩展点（八类钩子 + hooks.json + 信任确认） | [stages/v0.14](stages/v0.14-hooks.md) |
| v0.15 | Read-only Subagent | ✅ 完成 | 只读并行子 Agent（独立上下文 + 摘要回传） | [stages/v0.15](stages/v0.15-read-only-subagent.md) |
| v0.16 | TUI 重新设计 | ✅ 完成 | 基于 Ink 重写终端界面（布局/输入/消息/状态/滚动） | [stages/v0.16](stages/v0.16-tui-redesign.md) |
| v0.16.1 | Plan Mode | ✅ 完成 | 只读规划模式（enter/exit_plan_mode + plan 权限模式） | [stages/v0.16.1](stages/v0.16.1-plan-mode.md) |
| v0.17 | 开源可用版本 | ✅ 完成 | 第一个可公开推荐试用的 MVP（doctor/preflight/Windows shell/文档套件） | [stages/v0.17](stages/v0.17-open-source-release.md) |
| v0.18 | VSCode 扩展入口 | ✅ 完成 | VSCode 侧边栏界面（chat/会话历史/权限审批/bash 终端），**成为主要界面** | [stages/v0.18](stages/v0.18-vscode-extension.md) |
| v0.19 | Turn 生命周期与可中断执行 | ✅ 完成 | turn 互斥 + AbortSignal 全链路中断 + transcript 修复 + 中断重发（治本：修复 agent 运行时仍可发送消息的并发问题） | [stages/v0.19](stages/v0.19-turn-lifecycle-cancellation.md) |
| v0.20 | Skill Packages | ✅ 完成 | 多文件技能包（references/templates/examples/scripts）+ manifest 启动索引（完整 workspace 相对路径）+ 复用 read_file 按需读取（不设独立工具）+ Dirent/lstat 拒 symlink + 脚本不自动执行（经 bash + PermissionGate） | [stages/v0.20-skill-packages.md](stages/v0.20-skill-packages.md) |
| v0.21 | 配置系统重构 | ✅ 完成 | 结构化 `warpcode.jsonc` 主配置 + `auth.json` 密钥独立存储 + 多 provider/多模型注册表 + `.env` 降级为环境覆盖通道 + feature flags 收拢 + 干净替换（不背迁移双轨，吸收原 v1.2 Multi-Provider Factory） | [stages/v0.21-config-overhaul.md](stages/v0.21-config-overhaul.md) |

### v1.x → v2.0 中长期路线

排序原则：先做杠杆最高的（让 agent 能力倍增），再做体验打磨和安全加固。

| 版本 | 名称 | 状态 | 核心能力 | 设计文档 |
|------|------|------|---------|---------|
| v1.0 | MCP 支持 | ✅ 完成 | 完整接入 Model Context Protocol：Tools + Resources + Roots + Elicitation + OAuth 2.1 PKCE；Deferred Tools + ToolSearch 元工具（注意力保护）；.mcp.json 生态配置兼容；server 信任审批；tool annotations/progress/list_changed | [stages/v1.0](stages/v1.0-mcp.md) |
| v1.1 | LSP 集成 | ✅ 完成 | 基于语义的代码理解：单聚合 `lsp` 工具（hover/definition/references/documentSymbol/workspaceSymbol/implementation/incomingCalls/outgoingCalls 8 个只读操作）+ **push/pull 双诊断通道**（race-to-unblock，编辑后亚秒级类型/lint 反馈，含只 pull 的 lint server）+ **24 个内置 server catalog**（语义 + eslint/oxlint/biome 等 lint）+ 多 server 并行扇出 + warpcode.jsonc 配置覆盖 | [primer](stages/v1.1-lsp-primer.md) / [spec](stages/v1.1-lsp.md) |
| v1.1.1 | 配置页统一 | ✅ 完成 | VSCode 扩展设置页改造：合并右上角 MCP/⚙️ 两个入口为单一入口，设置页改为左侧 tab 导航 + 右侧内容（通用 / Providers / Credentials / MCP / LSP / 功能 / 配置文件 七个 tab），补齐通用外观设置（字体、宽度等）的 UI 缺口 | [spec](stages/v1.1.1-settings-unification.md) |
| v1.2.0 | 项目导航 | ✅ 完成 | "地图"能力：`find_file` 模糊文件查找（fzf 打分 + frecency/mtime，纯内存）+ `project_overview` 全貌（静态 priority=60 段 + 工具）+ `lsp_diagnostics` 主动诊断（file/workspace）+ workspace 诊断动态段 + `typeDefinition`/workspaceSymbol 增强 + ContentModified 重试 + grep 大文件流式修复；三个新 feature 开关热切换 | [spec](stages/v1.2.0-project-navigation.md) |
| v1.3 | Plugin System | 社区扩展能力（自定义 tool/skill/hook/**贡献 LSP server catalog 条目**） |
| v1.4 | IDE Integration 深化 | 编辑器工作流深化（v0.18 已有基础版；剩余：diff apply、selection context、diagnostics 内联展示）；**LSP 写操作**：rename（应用 WorkspaceEdit）、codeAction/quickfix、formatting |
| v1.5 | Advanced Orchestration | 复杂 agent 协作（v0.15 已有只读 subagent；剩余：reviewer/planner/verifier、可写子 agent、workflow 编排） |
| v1.6 | OS-level Shell Sandbox | 系统级安全加固（bubblewrap/Seatbelt/Job Object），最后一步；**把 LSP server 子进程纳入沙箱**（文件系统视图、网络限制，针对会联网/下依赖的 server） |
| v2.0 | Local Coding Agent | 稳定总和——v0.x + v1.x 全部能力的产品级主版本 |

> 📌 原 v1.2 "Multi-Provider Factory" 已提前到 **v0.21 配置系统重构**中一口气完成——多 provider/多模型是配置重构的核心动因，拆成两个版本会产生半成品配置层。

---

## v0.0 项目初始化：确立项目边界

**状态**：✅ 完成 | **详细文档**：[stages/v0.0-project-bootstrap.md](stages/v0.0-project-bootstrap.md)

建立 Warpcode 的开源项目基础，让项目有清晰定位和最小工程骨架。

**核心范围**：README 产品说明、MIT License、技术栈说明、项目原则、TypeScript/Node.js 项目初始化（npm、tsconfig、vitest）、基础目录结构。

**验收**：可以 `npm install`、`npm test`、运行最小 CLI 命令，README 能清楚说明项目是什么。

---

## v0.1 Chat Runtime：最小模型通信

**状态**：✅ 完成 | **详细文档**：[stages/v0.1-chat-runtime.md](stages/v0.1-chat-runtime.md)

先不做工具，只实现一个可以和模型进行流式对话的 CLI。

**核心范围**：CLI 入口、用户输入读取、模型 API 调用、streaming 输出、简单会话日志、基础错误处理、API key/model 配置读取。暂不做 tool use、文件操作、bash、memory。

**学习重点**：LLM Messages API、streaming response、system prompt、conversation history、API error handling、session log 基本结构。

**验收**：运行 `warpcode`，输入"你好，介绍一下你自己"，能流式输出回答并保存日志。

---

## v0.2 Manual Tool Loop：手写工具调用循环

**状态**：✅ 完成 | **详细文档**：[stages/v0.2-manual-tool-loop.md](stages/v0.2-manual-tool-loop.md)

实现最核心的 agent harness 机制：模型请求工具 → harness 执行工具 → 工具结果回灌 → 模型继续推理。

**核心范围**：ToolDefinition/ToolResult/ToolContext/ToolRegistry/ToolExecutor 定义、Workspace 抽象 + path safety、扩展 LlmMessage/LlmStreamEvent 支持 tool use、手写最小 agent loop（最大循环次数保护）、callbacks 解耦 CLI IO、第一个工具 `read_file`。暂不做文件编辑、权限、bash。

**学习重点**：tool schema、tool use 协议、manual agent loop、stop reason、tool result 回灌、provider adapter 隔离不同模型格式、workspace boundary 安全、为什么 SDK tool runner 不适合第一阶段。

> ⚠️ **这是整个项目最重要的学习节点**——manual tool loop 是所有后续能力的基础，不要跳过。

**验收**：输入"请阅读 README.md 并总结这个项目"，模型主动调用 `read_file("README.md")`，根据内容生成总结。

---

## v0.3 Workspace Read Agent：只读代码理解能力

**状态**：✅ 完成 | **详细文档**：[stages/v0.3-workspace-read-agent.md](stages/v0.3-workspace-read-agent.md)

让 Warpcode 可以作为只读代码分析 agent 使用。

**核心范围**：`read_file` / `list_files` / `glob` / `grep` 四个只读工具，workspace root 管理，path safety，文件大小限制，工具结果截断。暂不做修改文件、执行命令、自动修复。

**学习重点**：coding agent 如何理解代码仓库、搜索工具为什么比 bash 更可控、workspace sandbox 边界、长工具结果处理。

**验收**：输入"请分析这个项目的目录结构、入口文件和主要模块"，agent 通过 glob/grep/read_file 自行探索并总结。

---

## v0.3.1 Provider Creation Cleanup：收敛模型创建入口

**状态**：✅ 完成

在不引入多 provider 复杂度的前提下，把 CLI 中直接创建具体模型 adapter 的逻辑收敛到 LLM 层。

**核心范围**：新增 `createLlmProvider` 工厂函数，CLI 不再直接 `new OpenAICompatibleProvider`，根据 `WARPCODE_PROVIDER` 创建 provider，当前仍只支持 `openai-compatible`。不新增第二个 provider、不引入 registry。

**学习重点**：为什么 CLI 不应直接依赖具体 adapter、工厂函数和完整多 provider 架构的边界、如何避免单 provider 阶段过度设计。

**验收**：`src/cli/main.ts` 只调用统一 provider 创建函数；替换 provider 创建方式不需要修改 REPL、agent loop、tool system 或 workspace。

---

## v0.4 File Edit Agent：最小代码修改能力

**状态**：✅ 完成 | **详细文档**：[stages/v0.4-file-edit-agent.md](stages/v0.4-file-edit-agent.md)

让 Warpcode 能够修改文件，但必须经过用户确认。

**核心范围**：`edit_file` / `write_file`，diff preview，edit 前必须 read，staleness check（编辑前检查文件是否已变化），用户确认后写入，修改后展示结果。暂不做 bash、自动测试、自动提交。

**学习重点**：coding agent 如何安全编辑文件、为什么 edit tool 比 bash 写文件更好控制、diff preview 的产品价值、文件并发修改/staleness check。

**验收**：输入"把 README.md 里的某句话改得更简洁"，agent 读取文件 → 提出修改 → 展示 diff → 请求确认 → 应用修改 → 总结结果。

---

## v0.5 Permission Harness：权限系统

**状态**：✅ 完成 | **详细文档**：[stages/v0.5-permission-harness.md](stages/v0.5-permission-harness.md)

建立 Warpcode 的安全边界，让所有有副作用的操作都经过策略控制。

**核心范围**：PermissionPolicy、PermissionDecision（allow/confirm/deny + decisionReason）、PermissionGate（工具调用前统一决策）、two-phase tool API（prepare → confirm → commit）、PermissionMode（default/dontAsk/acceptEdits/bypassPermissions）、抽象 AskUser 交互边界（权限逻辑不绑定 CLI prompt）、`.warpcode/config.json` 配置文件。暂不做 plan mode、AI 权限分类器、完整 bash sandbox、MCP permission。

**初版策略**：read_file/grep/glob → allow；edit_file/write_file → confirm；bash → confirm；危险 bash → deny。

**学习重点**：agent harness 为什么必须有权限系统、模型意图和用户授权的分离、为什么权限决策应集中在 PermissionGate 而非散落工具里、PermissionMode vs PermissionPolicy、用户拒绝后 agent 如何继续、安全与体验的平衡。

**验收**：模型尝试写文件时弹出 `Approve edit to src/foo.ts? [y/N]`，用户拒绝后模型收到拒绝结果并调整方案。

---

## v0.6 Bash & Test Runner：命令执行与验证

**状态**：✅ 完成 | **详细文档**：[stages/v0.6-bash-test-runner.md](stages/v0.6-bash-test-runner.md)

让 Warpcode 能运行测试、lint、构建等命令，完成真实编程任务的 verify loop。

**核心范围**：`bash` tool、timeout、stdout/stderr capture、exit code 处理（非零退出码不视为错误）、长输出截断、command permission、失败后继续修复。暂不做完整 shell sandbox、自动 git push、外部网络自动放行（这些拆到后续阶段）。

**学习重点**：子进程管理、命令超时、长输出处理、测试失败反馈给模型、真实 coding agent 的 verify loop（修改→验证→修复→再验证）。

**验收**：输入"修复这个测试失败的问题"，agent 运行测试 → 读取失败输出 → 定位代码 → 修改 → 再跑测试 → 输出最终结果。

---

## v0.6.1 Web Search & Fetch Tool：受控网络检索能力

**状态**：✅ 完成 | **详细文档**：[stages/v0.6.1-web-search-fetch.md](stages/v0.6.1-web-search-fetch.md)

让 Warpcode 在用户授权下查询公开网络信息，获取外部文档、错误信息和 API 用法。可选能力，不配置则不注册。

**核心范围**：`web_search` / `web_fetch` 工具，搜索 provider 抽象（首发 Tavily），网络请求 timeout，结果数量/长度限制和截断，tool result metadata（query/url/source count/truncated），permission gate 集成（网络操作需确认），防止模型自动发送本地代码/secret 到外部服务，外部内容视为不可信数据（防 prompt injection）。暂不做登录态抓取、JS 渲染、大规模爬取、深度研究 agent。

**学习重点**：coding agent 何时需要外部信息、为什么网络工具属于权限系统一部分、如何防止本地敏感信息外泄、如何处理网页 prompt injection、web 工具与 bash 网络命令的边界。

**验收**：输入"查一下 Vitest 最新版本里如何只运行一个测试文件"，agent 请求确认搜索 → 调用 web_search → 选 URL → 请求确认 fetch → 调用 web_fetch → 基于来源回答。

---

## v0.6.2 Bash Safety Hardening：命令执行安全增强

**状态**：✅ 完成 | **详细文档**：[stages/v0.6.2-bash-safety-hardening.md](stages/v0.6.2-bash-safety-hardening.md)

在 v0.6 的 bash 工具基础上补强安全边界，降低误删文件、泄漏 secret、失控进程和意外联网的风险。实用级增强，不承诺完整 OS-level sandbox。

**核心范围**：命令五级风险分类（read_only/test_or_build/workspace_write/network_or_external/dangerous），ShellProvider 抽象（收敛 shell 差异），固定 cwd 为 workspace root，环境变量白名单，输出 secret 脱敏，timeout 后清理进程树，危险命令（rm -rf /、sudo、dd 等）默认拒绝，识别常见网络命令（curl/wget/npm install/git push）归到 network_or_external，tool result metadata 记录 riskLevel/exitCode/timedOut/truncated。暂不做容器/VM 隔离、package manager postinstall 隔离。

**学习重点**：为什么 bash 安全比文件工具更难、风险分类与权限模式如何结合、timeout 后为什么要清理整个进程树、环境变量和命令输出为什么都可能泄漏 secret、实用级 hardening 和完整 sandbox 的边界。

**验收**：输入"运行测试"，`npm test` 被识别为 test_or_build；输入 `rm -rf /` 直接拒绝；超时命令终止子进程。

---

## v0.7 Session Persistence：会话持久化与恢复

**状态**：✅ 完成 | **详细文档**：[stages/v0.7-session-persistence.md](stages/v0.7-session-persistence.md)

让 Warpcode 不只是一次性工具，而是一个可恢复、可调试的 agent runtime。

**核心范围**：JSONL transcript（`.warpcode/sessions/*.jsonl`，每行一个事件），独立 session metadata（`.meta.json`，记录 model/provider/时间/轮数/token 用量），`session list` / `session resume <id>` / `session replay <id>` 子命令，启动时"继续上次会话"提示，crash recovery（通过全局 `currentSessionId` 指针统一正常退出和崩溃场景，不用 session_end 事件）。

**设计决策**：不引入 session_end 事件或 active/ended 状态——resume 对所有会话一视同仁，不论怎么停的；通过全局指针而非扫描目录定位"当前会话"。

**学习重点**：agent 会话如何持久化、为什么 transcript 对调试重要、如何设计 replayable event log、session 与 messages 的区别。

**验收**：`warpcode resume <session-id>` 能继续上次任务；`warpcode replay <session-id>` 能只读回放。

---

## v0.8 Context Manager：上下文管理

**状态**：✅ 完成 | **详细文档**：[stages/v0.8-context-manager.md](stages/v0.8-context-manager.md)

解决 messages 无限增长问题，让长任务可持续运行。

**核心范围（已实现）**：
- **Token 估算**：字符数 ÷ 3 × 1.15 安全系数
- **按 API round 分组裁剪**：以 assistant.message.id 为边界分组，超限裁剪早期历史，保留 System Prompt + 最近 10 个 API round
- **工具结果压缩**：头+尾+省略标记（代码已实现，主循环暂未主动接入，等真实需求）
- **阈值策略**：安全区不处理，警戒区 trim，危险区 console.warn（summary 重型能力留到后续）

**未实现（有意识地延后）**：summary message（需要额外调 LLM + boundary marker，复杂度高）、todo/plan 保护（关键词识别不可靠，真正的保护需要结构化存储——那是 v0.9 的做法）。

**学习重点**：agent context 为什么会爆、工具结果如何污染上下文、summary 的风险（有损压缩、信息漂移）、哪些信息应该保留/丢弃、为什么 v0.8 不做"识别并保护 todo 文本"而留给 v0.9 结构化方案。

**验收**：长任务不会因 context overflow 崩溃，裁剪后仍超限会打警告。详细设计决策、实现表格和 postmortem 见 [stages/v0.8](stages/v0.8-context-manager.md)。

---

## v0.9 Plan & Todo：任务状态管理

**状态**：✅ 完成 | **详细文档**：[stages/v0.9-plan-and-todo.md](stages/v0.9-plan-and-todo.md)

让 Warpcode 在长任务中显式维护计划和进度，解决 philosophy.md "目标准确性"中的**目标记忆 + 进度追踪**。

**术语澄清**：v0.9 只做**结构化 Todo**（类似 Claude Code 的 TodoWrite 工具），**不做 Plan Mode**（Shift+Tab 只读规划模式）。Plan Mode 涉及工具集运行时切换和模式 UI，改动量约等于再做一个 v0.9，放到 v0.16.1（已实现）。

**核心范围**：
- **结构化 TodoState**：`TodoItem[]`（content/status/activeForm），完全覆盖式更新（无 id、无 CRUD）
- **`update_todo` 工具**：模型用它原子替换 todo 列表，幂等粗粒度；何时创建/更新由模型自主判断（通过工具 description 教育），不是用户开关
- **独立 system 消息注入**：每次调用 LLM 前把当前 todos 转成 system 消息，放在最新 user 之前——保护 prompt caching（原始 System Prompt 不变），又让模型总能看到进度
- **CLI 实时展示**：复选框进度（`[x]`/`[🔄]`/`[ ]`）
- **Resume 恢复**：从 messages 反向扫描最后一次 `update_todo` 调用提取 state，复用 v0.7 现有机制，不新增 session log 事件
- **全部完成自动清空**，避免污染后续对话
- 可通过 `WARPCODE_DISABLE_TODO=1` 禁用

**关键设计决策**：
- 完全覆盖语义 vs CRUD：面向 LLM 的工具应该幂等、粗粒度、无状态
- 独立 system 消息注入 vs 塞 System Prompt 末尾：节省 75% prompt caching 成本
- 内存（RunningSession.todos）+ messages（tool_call 天然记录）双层存储，不新增持久化路径
- Todo 是会话内的，跨会话知识是 v0.11 Memory 的职责

**学习重点**：为什么 coding agent 需要 plan/todo、状态如何从模型文本结构化出来、长任务中如何减少迷失、prompt caching 对注入方式选择的影响、为什么"模型自主"比"用户开关"更符合 agent 产品定位。

**验收**：多步骤任务中终端显示 Todo 进度条；session resume 后 todo 完整恢复。详细设计决策、数据结构、prompt caching 成本分析见 [stages/v0.9](stages/v0.9-plan-and-todo.md)。

---

## v0.10 Git Workflow：提交与推送工作流

**状态**：✅ 完成 | **详细文档**：[stages/v0.10-git-workflow.md](stages/v0.10-git-workflow.md)

让 Warpcode 在用户明确授权下完成本地变更整理、提交、推送 feature branch，走完"本地修复验证"到"远端推送"的最后一公里。

**为什么做**：v0.1-v0.9 解决了"agent 能不能在本地完成代码任务"，但真实编程工作流的终点不是"代码改完了"——要 commit、要 push。让用户每次手动 git add/commit/push 大幅削弱 agent 价值。但 git 是高风险区域，必须加专项护栏。

**核心设计决策**：
- **不做独立 git 工具**，全部 git 操作通过 bash 执行——在 bash-risk + PermissionGate + tool description 三个已有环节叠加专项规则，不膨胀 tool schema
- **read_only bash 自动放行**：git status/diff/log/ls/cat 等零副作用命令不弹确认，verify loop 零摩擦
- **git 高危操作三档处置**：
  - 硬拒绝（dangerous，任何模式不放行）：`git push --force`、`git push origin main/master/release/develop`、`git config --global`、`gh pr merge`
  - 强制确认（bypassPermissions 也绕不过）：`git reset --hard`、`git clean -fd`、`git checkout -- .`、网络命令（push/pull/fetch/clone/gh pr create）
  - 普通确认（bypassPermissions 可放行）：git add/commit/merge/rebase 等 workspace_write
- **gh CLI 渐进启用**：bootstrap 阶段检测 `gh --version` + `gh auth status`，根据检测结果动态构建 bash description（有 gh 教 gh pr create，没 gh 提示安装）
- **通过工具 description 引导流程**（类比 v0.9 todo/prompt.ts 模式）：bash 工具 description 包含完整 Git 安全协议 + Commit/Push 分步指引，不放进全局 System Prompt
- **不做自动 push**：push 必须由模型主动发起、用户明确确认

**新增/修改文件**：bash-risk.ts 增强（git/gh 精细模式）、permission gate 增强（read_only auto-allow + git_destructive force-confirm）、[bash-prompt.ts](src/tools/bash-prompt.ts) 新增（Git 操作指引）、bash.ts 改为 `createBashTool(capabilities)` 工厂函数、[gh-detect.ts](src/tools/gh-detect.ts) 新增（gh 能力检测）、ShellProvider 白名单加入 GH_TOKEN/GITHUB_TOKEN。

**学习重点**：为什么 git push 本质是远端发布而非本地操作、如何在通用机制上叠加专项规则而不膨胀工具集、工具 description 教育 vs harness 强制执行的边界、能力检测（progressive enhancement）的模式、能力与风险成正比展示（信息收集不打扰、关键决策才打断）。

**验收**：
- git status/diff/log 等只读命令无确认直接执行
- git add/commit 弹 workspace_write 确认
- git push 弹 network 强制确认（bypassPermissions 不放行）
- git push --force / push origin main 直接拒绝不弹框
- git reset --hard 弹 git 专属警告的强制确认
- 有 gh 时模型知道用 `gh pr create`，没 gh 时提示安装

详细验收场景、风险等级映射表、正则设计、测试计划见 [stages/v0.10](stages/v0.10-git-workflow.md)（1293 行完整规格）。

---

## v0.11 Project Instructions：项目指令文件

**状态**：✅ 完成 | **详细文档**：[stages/v0.11-project-instructions.md](stages/v0.11-project-instructions.md)

让 Warpcode 启动时自动加载项目根目录下的指令文件，注入 system prompt，让 AI 知道"这个项目的规则是什么"。类比 README.md 给人看、AGENTS.md 给 agent 看——它们是项目说明书的两面。

> 背景：当前 Warpcode 仓库根目录已有 `CLAUDE.md`，它正在被 Claude Code 读取指导我怎么写代码。但 Warpcode 自己运行时反而不读项目指令文件，这是一个明显的缺失。

**文件命名策略**：以 `AGENTS.md` 为主文件名（厂商中立、社区 emerging standard），同时支持多厂商回退链。

```
文件发现优先级（从高到低）：
1. .warpcode/AGENTS.md   ← Warpcode 专属覆盖（当需要 Warpcode 专属指令时）
2. AGENTS.md              ← 主文件名，厂商中立（推荐）
3. CLAUDE.md              ← 兼容已有 Claude Code 项目
4. .cursorrules           ← 兼容 Cursor 项目
5. .github/copilot-instructions.md ← 兼容 Copilot 项目
6. ~/.warpcode/AGENTS.md ← 用户全局指令（跨项目偏好）
```

> 为什么主文件名选 AGENTS.md 而非 WARPCODE.md：agent 生态正在碎片化（Claude Code/Cursor/Copilot/Codex/Warpcode…），用户不可能为每个工具维护一份指令文件。AGENTS.md 是面向"agent"这个角色而非特定产品的命名，类似 `.gitignore` 不叫 `.githubignore`。最好的标准就是所有工具都认的那个。

**核心范围**：
- 启动时从 workspace 根目录按上述优先级链发现并加载指令文件
- 支持向上遍历目录链（父目录的 AGENTS.md 也加载，类似 .gitignore 级联）
- 多文件合并：按优先级顺序拼接，高优先级文件覆盖低优先级的同名规则（或全部追加，具体设计留到实现时决定）
- `.warpcode/rules/*.md` 分文件细粒度规则（按 glob 条件加载，后续版本考虑）
- 注入 system prompt 时放在静态 prefix 之后、动态内容之前（保护 prompt caching，避免每次注入都让缓存失效）
- 内容截断到合理长度（如单文件 40KB）
- **不提供 AI 写指令文件的工具**——用户用 edit_file/write_file 自己编辑即可，这是"用户配置"而非"AI 记忆"

**学习重点**：agent 如何感知项目环境、多厂商兼容策略、目录遍历加载配置、system prompt 的静态/动态边界对 prompt caching 的影响、项目级 vs 用户级配置的优先级关系、开放标准 vs 厂商锁定的工程取舍。

**为什么不与 Auto-Memory 合并**：Project Instructions 是用户手写、随代码提交、零安全风险；Auto-Memory 是 AI 自主写入、跨会话积累、有安全风险（密钥泄漏/prompt injection/错误记忆）。两者是本质不同的东西，分开做更干净。

**验收**：
- 在项目根目录创建 `AGENTS.md` 写入"这个项目用 npm，不要用 pnpm；注释用中文"，Warpcode 启动后自动加载指令，回答和行为遵守这些规则
- 在已有 `CLAUDE.md` 的项目里运行 Warpcode（如当前 Warpcode 仓库自身），能自动识别并加载
- 指令内容注入在静态 system prompt 之后，不破坏 prompt caching

---

## v0.12 Auto-Memory：AI 自主记忆

**状态**：✅ 完成 | **详细文档**：[stages/v0.12-auto-memory.md](stages/v0.12-auto-memory.md)

让 Warpcode 可以跨 session 保存 AI 主动提议的有用信息——这是“agent 自己的项目笔记本”。每次写入必须先向用户展示预览并获得确认。

> 与 v0.11 的区别：Project Instructions 是用户手写、提交到 git 的正式规则；Auto-Memory 是 AI 提议、用户确认后保存在本地 `.warpcode/memory/` 的历史观察，可能过时，需要漂移教育和大小控制。

**核心范围**：
- 项目本地 `.warpcode/memory/`，v0.12 不做全局 `~/.warpcode/memory/`
- `MEMORY.md` 人类可读索引 + `<type>/<slug>.md` 主题文件
- 记忆四分类：`user` / `feedback` / `project` / `reference`
- `write_memory` two-phase 工具：prepare 预览 → PermissionGate 强制 confirm → commit 落盘
- `bypassPermissions` 仍强制确认；`dontAsk` 下拒绝写入
- 安全规则：不记密钥/大段代码/可从代码派生的事实/临时上下文；slug 严格 kebab-case 防路径穿越；拒绝 symlink 重定向
- 单主题正文最大 2KB，why 最大 500B，启动加载总量最大 32KB
- 启动时静态加载 `<type>/*.md`，priority=200 注入 system prompt；`MEMORY.md` 不重复注入
- 对超过 30 天的记忆添加漂移警告，要求模型验证后采信
- `memoryWritten` Runtime 事件 + CLI 保存通知
- `WARPCODE_DISABLE_MEMORY=1` 同时禁用加载和 `write_memory` 工具注册
- v0.12 不做：`read_memory`、智能相关性检索、子代理自动提取、全局/团队记忆、update/delete 工具

**学习重点**：长期记忆与工作记忆的生命周期差异、静态 prompt caching 边界、AI 写入持久状态的确认模型、记忆漂移教育、可派生信息不入记忆、文件系统安全。

**验收**：用户说“以后这个项目默认使用 npm，不要用 pnpm”，Warpcode 调用 `write_memory`，展示 type/slug/content/why/路径预览；用户确认后写入主题文件和索引。重启新会话后，启动 banner 显示已加载 memory，模型遵守该偏好。

---

## v0.13 Skills：任务技能机制

**状态**：✅ 完成

**核心范围（已实现）**：
- `.warpcode/skills/<name>/SKILL.md` 项目技能格式，扁平 frontmatter + 16KB UTF-8 正文上限
- 四个 bundled skills：code-review、test-writer、refactor、bug-fix；项目技能可同名覆盖
- 启动时只注入名称/描述/when-to-use，激活后才注入 priority=300 完整正文
- `/skill list`、`/skill <name>`、`/skill unload` Runtime/CLI API
- 模型可调用 `skill` 工具，按非只读动作经过 PermissionGate 确认
- 加载/卸载重建静态 system prompt；同一 manual tool loop 的下一模型 round 立即生效
- `skillLoaded` / `skillUnloaded` Runtime 事件；活跃技能不做 session 持久化

**学习重点**：skill 和 system prompt 的区别、progressive disclosure、如何避免基础 prompt 过大、任务特定知识如何加载。

**验收**：输入 `/skill code-review` + "请审查当前 diff"，Warpcode 加载 code-review skill 并按其规则工作。

---

## v0.14 Hooks：生命周期扩展点

**状态**：✅ 完成 | **详细文档**：[stages/v0.14-hooks.md](stages/v0.14-hooks.md)

让 Warpcode 具备可扩展的 harness 生命周期事件。

**核心范围（已实现）**：
- 八类钩子：`beforeModelRound` / `afterModelRound` / `beforeToolCall` / `afterToolCall` / `afterFileWrite` / `afterCommand` / `onError` / `afterUserTurn`
- `.warpcode/hooks.json` 配置（event → command 映射），`WARPCODE_DISABLE_HOOKS=1` 禁用
- 首次加载项目 hooks 需用户信任确认（hook_trust 权限提示），`hookExecuted` runtime 事件
- `src/hooks/` 模块：registry（注册表）/ config（配置读取）/ executor（命令执行）/ types（事件类型）

**学习重点**：harness 如何开放扩展点、hooks 和 tools 的区别、如何让外部逻辑插入 agent runtime、自动化和安全边界。

**验收**：配置 `{"hooks": {"after_file_write": "npm run format"}}`，文件修改后自动执行格式化并记录 hook 执行事件。

---

## v0.15 Read-only Subagent：最小子 Agent

**状态**：✅ 完成 | **详细文档**：[stages/v0.15-read-only-subagent.md](stages/v0.15-read-only-subagent.md)

引入 subagent，但只做只读场景，避免一开始复杂化。

**核心范围（已实现）**：
- `run_subagent` 工具 + `src/subagent/` 模块（run-subagent / result-summary / tool-filter / config / types）
- 只允许只读工具（read_file / list_files / glob / grep 等），独立上下文、最大轮数限制
- 只回传结果摘要，避免探索细节污染主上下文
- 主 agent 可并行启动多个子 agent 探索不同维度

**学习重点**：为什么需要 subagent、上下文隔离、并行探索、主 agent 与子 agent 的职责边界、subagent 不是"多个模型聊天"而是 harness orchestration。

**验收**：输入"请分别搜索认证、路由、数据库相关代码"，Warpcode 启动多个只读 subagent 并行搜索，主 agent 汇总结果。

---

## v0.16 TUI 重新设计：终端交互界面

**状态**：✅ 完成 | **详细文档**：[stages/v0.16-tui-redesign.md](stages/v0.16-tui-redesign.md)

基于 Ink 重写终端界面，改善核心体验。

**核心范围（已实现）**：chat 区域、tool call 区域、todo 区域、diff preview 区域、status line、approve/reject 操作、keyboard shortcuts；多行输入、光标定位、消息视觉区分、状态信息（耗时/token）、平滑滚动。

> ⚠️ **现状**：v0.17 起 macOS Terminal.app 下 TUI + 中文 IME 会闪退，`npm run dev` 自动降级为 CLI；v0.18 VSCode 扩展成为主要界面后，TUI/CLI 均不再主动维护。

---

## v0.16.1 Plan Mode：只读规划模式

**状态**：✅ 完成 | **详细文档**：[stages/v0.16.1-plan-mode.md](stages/v0.16.1-plan-mode.md)

引入用户可切换的 Plan Mode：进入后 agent 只读、不写，让用户在大改动前先审阅方案，批准后才退出模式动手。

**核心范围（已实现）**：
- `plan` 作为第五种 PermissionMode（`default` / `dontAsk` / `acceptEdits` / `bypassPermissions` / `plan`），非只读工具在权限检查链最前端被短路拒绝
- `enter_plan_mode` / `exit_plan_mode` 工具；exit_plan_mode 提交计划（plan 全文 + 结构化 Todo 步骤），经用户批准后恢复到进入前的模式
- `/plan` / `/normal` 斜杠命令切换；`modeChanged` runtime 事件；resume 时恢复进入前的权限模式
- `src/working-memory/plan-mode/` 动态注入模块

**学习重点**：什么是"运行模式"——harness 层行为约束；Mode vs Permission（Permission 是"这个操作要不要允许"，Mode 是"整个 agent 现在能不能这么想"）；工具集运行时切换的坑。

**验收**：`/plan 帮我重构整个 auth 模块` → 进入 Plan Mode → agent 只读探索 → 输出分步计划 → 用户 Approve → 退出 Plan Mode → 开始执行。

---

## v0.17 开源可用版本

**状态**：✅ 完成（v0.17.0-beta.x 已发布）| **详细文档**：[stages/v0.17-open-source-release.md](stages/v0.17-open-source-release.md)

形成第一个可以公开推荐别人试用的版本。

**核心范围（已实现）**：`warpcode doctor` 自检命令、preflight 启动检查、首启欢迎 banner、多级 `.env` 加载（cwd 优先 + `~/.warpcode/.env` 全局兜底）、Windows shell 支持（Git Bash / WSL / 实验性 PowerShell + `WARPCODE_SHELL` 覆盖）、跨平台 CI（GitHub Actions）、完整文档套件（quickstart/configuration/usage/security/faq/troubleshooting）、examples/ 示例项目、`warpcode doctor --json`。

> 📌 **v0.17.0-beta.0 起项目由 LoopForge 改名为 Warpcode**：环境变量 `LOOPFORGE_*` → `WARPCODE_*`，配置目录 `.loopforge/` → `.warpcode/`（见 [CHANGELOG.md](../CHANGELOG.md)）。

**验收**：新用户通过 README 在 10 分钟内安装并运行 Warpcode，完成一次简单代码阅读或修改任务。

---

## v0.18 VSCode 扩展入口

**状态**：✅ 完成 | **详细文档**：[stages/v0.18-vscode-extension.md](stages/v0.18-vscode-extension.md)

把 Warpcode 带进 VSCode，作为扩展提供完整的 chat + 编辑 + 审批体验。**v0.18 起 VSCode 扩展是主要界面**（TUI 在 macOS Terminal.app 下有无法在应用层解决的 IME 闪退问题，VSCode 扩展的输入框由 Chromium 处理，中文输入法原生可用）。

**核心范围（已实现）**：
- `src/entrypoints/vscode/`：extension.ts（激活入口）、webview/provider.ts（WebviewViewProvider）、webview/runtime-host.ts（runtime 事件 ↔ postMessage 桥接）、components/（Preact：Chat、ToolCard、SettingsPage/SetupForm）、lib/markdown.ts（轻量 Markdown 渲染器）
- bash-pty.ts：Pseudoterminal 实现，bash 工具输出实时显示在终端面板
- config.ts：以 `~/.warpcode/.env` 为唯一配置真相源（与 CLI 共享，读取优先级 process.env > 全局 .env）；ui-settings.ts、logger.ts
- 会话历史、外观设置、工具结果一键打开文件
- 构建产物 `vscode/dist/`，vsix 打包 `npm run package:vscode`

---

## v0.19 Turn 生命周期与可中断执行

**状态**：✅ 完成 | **详细文档**：[stages/v0.19-turn-lifecycle-cancellation.md](stages/v0.19-turn-lifecycle-cancellation.md)

彻底解决"LLM 生成中用户仍能发送消息导致 turn 并发"的问题。在 runtime 层建立 turn 生命周期状态机（idle/running/waiting_permission/aborting/error），用 TurnController 保证单 turn 互斥，AbortSignal 全链路穿透到模型流/工具/ShellProvider/子 agent/hook，并在中断时修复 transcript 保证 tool_use/tool_result 配对合法。并发策略采用"中断重发"（运行中发送 = 中断当前 turn 后启动新 turn），runtime 通过 `statusChanged` 成为状态唯一真相源。

## v0.20 Skill Packages：多文件技能包

**状态**：✅ 完成 | **详细文档**：[stages/v0.20-skill-packages.md](stages/v0.20-skill-packages.md)

在 instruction-only Skills 已经过真实使用验证后，再扩展完整的多文件 Skill Package。这个阶段不阻塞当前发布。

**核心范围**：
- 支持 `SKILL.md` 同目录下的 `references/`、`templates/`、`examples/` 和 `scripts/`
- 技能资源清单（manifest）和相对路径解析
- 递归目录扫描与符号链接安全校验（Dirent + lstat）
- 单资源文件和整个技能包的大小限制
- 三级渐进披露：元数据目录 → `SKILL.md` 主流程 → 附属资源按需读取
- 附属资源不设独立读取工具；manifest 作为 priority=300 段索引以完整 workspace 相对路径列出，模型按需用 `read_file` 读取；脚本不自动执行，仍经过现有 `bash` 和 PermissionGate

**学习重点**：多文件技能包的数据模型、按需资源加载、技能资源和普通 workspace 文件的边界，以及为什么 Skill Package 不是 Plugin System（不设独立读取/执行工具，复用 read_file + bash）。

**验收**：一个项目技能可以在 `SKILL.md` 中引用 `references/security.md` 和 `templates/report.md`，模型激活技能后按需用 `read_file` 读取这些资源；symlink 资源会被拒绝，脚本不会绕过现有权限系统。

---

## v0.21 配置系统重构：结构化主配置 + 多 provider 多模型 + 密钥独立存储

**状态**：✅ 完成 | **详细文档**：[stages/v0.21-config-overhaul.md](stages/v0.21-config-overhaul.md)

v0.1 以来配置一直是"扁平 `.env` + 仅权限的 `config.json`"双文件形态，在单 provider、单模型阶段工作良好，但已经撑不起下一步的产品形态：主 agent 用 Claude Sonnet、子 agent 用 Haiku、标题生成用小模型、自建网关兜底——`KEY=VALUE` 无法表达 N 个 provider × N 个 model 的结构化关系。本阶段一口气把配置层重做成结构化、可扩展、密钥分离的形态，并同时落地多 provider/多模型支持（吸收原 v1.2 里程碑）。

参考 opencode 1.18 的配置设计（`providers` map + `provider/model` 引用 + 独立 auth.json），但有意不照搬：保留 Warpcode 的 PermissionMode UX 抽象、按域分文件、零重框架、密钥用单文件 JSON 不用数据库。

**核心范围**：
- 新建 `.warpcode/warpcode.jsonc`（JSONC，支持注释）作为结构化主配置：provider 注册表、模型选择、agent 模型绑定、权限策略、feature flags、运行时调优、网络检索
- 新建 `~/.warpcode/auth.json`（0600）独立存储密钥，与可提交的配置文件分离；v0.21 只用 `api_key`，`oauth` 仅在类型定义中预留（无任何运行时行为）
- `.env` 不取消但降级为"密钥与环境覆盖通道"（CI/容器/临时调试），不再是主配置
- 多 provider/多模型：`providers` map + `provider/model` 引用语法，内置 provider catalog + 用户 partial patch 合并
- 收拢散落的 `WARPCODE_DISABLE_*` 功能开关到配置文件；保留 PermissionMode 五种 UX，不改成 IAM 规则数组
- hooks.json / AGENTS.md 保持独立文件（安全边界和形态不同）
- 完整向后兼容：legacy adapter + `warpcode config migrate` 一键迁移 + 旧环境变量永久兜底
- VSCode 设置页改为分别管理凭证（auth.json）和项目配置（warpcode.jsonc）

**学习重点**：扁平 KV vs 结构化配置的边界、密钥与配置分离的安全模型、provider/model 注册表与 catalog+patch 合并、破坏性改造的向后兼容工程、为什么保留 PermissionMode UX 而不照搬 IAM 数组。

**验收**：一份配置可声明多个 provider 并让主/子 agent 用不同模型；auth.json 0600 权限且密钥可回退环境变量；只有旧 `.env` + `config.json` 的项目不改文件行为不变；migrate 命令可无损迁移并备份；JSONC 注释合法、错字段明确报错。

---

# 中长期路线（v1.x → v2.0）

排序原则：**先做杠杆最高的（让 agent 能力倍增），再做体验打磨和安全加固**。v0.20 完成了核心骨架，但离"产品级可用的本地 coding agent"还差一整个大版本，所以最终的稳定总和解构为 v2.0。

## v1.0 MCP 支持

v1.x 第一个里程碑——**杠杆最高**的功能。完整接入 Model Context Protocol，agent 能力直接从"十几个内置工具"扩展到整个 MCP 生态。

**完整范围**：Tools（discovery/call/annotations/progress/list_changed）+ Resources（list/read）+ Roots（workspace 声明）+ Elicitation（form 模式）+ OAuth 2.1 PKCE（远程 server 认证）+ stdio + streamable HTTP transport。

**关键设计——Deferred Tools + ToolSearch**：MCP 生态中一个 server 可暴露几十个工具，全量注入 schema 会导致上下文爆炸和注意力稀释。所有 MCP 工具默认只暴露名字，模型通过常驻的 `tool_search` 元工具按需加载完整 schema；支持 `alwaysLoad` 豁免和 token 阈值自适应（小项目不 defer）。

**生态兼容**：读标准 `.mcp.json`（与 VS Code/Cursor/Zed/Claude Code 共享配置）+ `warpcode.jsonc` 的 `mcp.servers` 段；项目级 server 首次连接需信任审批（fingerprint 变化重新审批）。MCP 工具投影为 `ToolDefinition` 走现有 ToolExecutor/PermissionGate/AbortSignal，不新增执行路径。

为什么放第一个：MCP 是标准协议，社区工具现成的不用自己写；投入一份实现，能力指数级扩展；deferred tools 解决了"开放工具集 vs 模型注意力"的核心张力；trust/permission/isolation 思路也是后续 Plugin System（v1.3）的前置。

## v1.1 LSP 集成

让 agent 从"靠 grep 瞎摸"变成"真懂代码结构"。接入 Language Server Protocol——spawn 常驻语言 server 子进程（gopls/typescript-language-server/pyright/rust-analyzer 等），经 stdio JSON-RPC 通信，获得语义级代码理解。读前导引见 [v1.1-lsp-primer.md](stages/v1.1-lsp-primer.md)（LSP 是什么、角色、生命周期、术语、坑），实现规格见 [v1.1-lsp.md](stages/v1.1-lsp.md)。

**核心范围（A 方案：只读语义 + 诊断闭环，不做写操作）**：

- 单个聚合 `lsp` 工具（不拆成 N 个工具，避免注意力稀释）+ 8 个只读 operation：`hover` / `goToDefinition` / `findReferences` / `documentSymbol` / `workspaceSymbol` / `goToImplementation` / `incomingCalls` / `outgoingCalls`；行列参数对模型用 1-based，内部转 0-based。
- **Push + Pull 双诊断闭环**：监听 `textDocument/publishDiagnostics`（push）；对声明 `diagnosticProvider`/动态注册 `textDocument/diagnostic` 的 server 主动 pull（含多 identifier 并行）。两路 **race-to-unblock**——谁先给当前文件产出诊断谁解锁 turn，慢通道后台继续合并（移植 opencode 方案，避免只 pull 不 push 的 lint server 漏诊断、避免逐 identifier 串行延迟）。`edit_file`/`write_file` 落盘后自动 touchFile，把类型/lint 错误以 `<diagnostics>` 块注入工具结果，形成亚秒级"改→看到错→修"回路。
- 新增顶层内核模块 `src/lsp/`（client/manager/catalog/diagnostic/formatter），用 `vscode-jsonrpc` 薄协议层（不用绑定 VS Code 宿主的 vscode-languageclient）；stdio only。
- **24 个内置 server catalog**：14 个语义/类型 server（typescript/gopls/pyright/rust-analyzer/clangd/sourcekit 等）+ 10 个 lint/额外语言 server（eslint/oxlint/biome/deno/astro/prisma/terraform/dockerfile/intelephense/dart），root 标记发现 + 二进制探测与安装引导；多 server 并行扇出（如 .ts 同时被 tsserver push 和 oxlint pull 诊断），typescript/deno 互斥。
- 三层质量保障：initialize/请求/诊断超时、崩溃隔离与重启一次、spawn 去重、stderr 消费、进程树清理、AbortSignal 穿透、`window/workDoneProgress/create` 应答与 `$/progress` 消费（避免 server 挂起）、`lspServerStatus` runtime 事件。
- 配置在 `warpcode.jsonc` 的 `lsp.servers` 段（禁用内置/覆盖 command·env·初始化选项/加自定义 server），`features.lsp` 开关（默认开，`WARPCODE_DISABLE_LSP=1` 可关）；LSP 工具作为独立权限类别走 PermissionGate。
- **覆盖率定位**：本范围对齐参考实现 opencode LSP 能力的约 80%+——只读操作、push/pull 双通道诊断 + race、多 server 扇出、生命周期/可靠性全部对齐；差距主要在 catalog 长尾（需要捆绑运行时/自动下载的 csharp/jdtls/kotlin/haskell 等）和自动下载安装（刻意不做，安全/体积考虑）。

**明确不在 v1.1（归入后续版本）**：

- WorkDoneProgress 转发到 VSCode 状态栏 UI、"Show LSP Servers"面板 + 手动重启、更多长尾 catalog server（csharp/jdtls/kotlin/ocaml/haskell 等需要捆绑运行时或自动下载的）→ v1.1.x 补丁。
- `workspace/diagnostic` 全项目诊断（v1.1 只 pull 当前文件）→ v1.2 Project Index。
- `rename` / `codeAction`(quickfix) / `formatting` 等**写操作**（返回 WorkspaceEdit 需要和 edit_file/diff preview/PermissionGate 整合）→ v1.4 IDE Integration 深化。
- 自动下载/安装 server（go install/npm install/GitHub release 拉二进制）、completion（逐字符补全对 agent 无用）、incremental text sync、HTTP transport → 不做或按需。

价值：代码理解质量显著提升（语义 vs 文本匹配），验证回路从几十秒压缩到亚秒；相对独立，不依赖其他 v1.x 模块；与 v1.2 Project Index 互补（LSP 实时查询 + Index 离线全量），并为 v1.3 插件贡献 server、v1.4 写操作、v1.6 沙箱隔离打基础。

## v1.1.1 配置页统一

VSCode 扩展的 UI 打磨补丁版本（不引入新的 agent 能力）。随着 v1.0 MCP、v1.1 LSP 落地，设置项已经超过两个顶部 tab 能承载的量，且 MCP 面板本质是配置管理却占着一个与 Chat 平级的入口；同时 `UiSettings`（字体、消息宽度等）早已定义却没有编辑界面。本版本把右上角两个入口合并为单一 ⚙️，设置页改为左导航 + 右内容的七 tab 结构（通用 / Providers / Credentials / MCP / LSP / 功能 / 配置文件），并补齐外观设置 UI。详细规格、线框图、验收场景见 [v1.1.1-settings-unification.md](stages/v1.1.1-settings-unification.md)。

## v1.2 Project Index（项目导航）

> ✅ **v1.2.0 已完成**（2026-08）。实现规格见 [v1.2.0-project-navigation.md](stages/v1.2.0-project-navigation.md)；本节是设计愿景，下方的"事实校正"表已更新为落地状态。v1.2.0 交付范围：find_file / project_overview / lsp_diagnostics / workspace 诊断段 / typeDefinition / workspaceSymbol 增强 / ContentModified 重试 / grep 大文件修复 + 三个 feature 开关热切换；**未做**（留后续版本）：VSCode 活动编辑器上下文（v1.2.1）、grep 排序与 rg-hybrid（v1.2.1）、Reference 跨项目挂载（v1.2.2+）。
>
> **手工 E2E 验收（8 场景）中修复的 4 个问题**：
> 1. 顶层列表 12 项截断把 `src/` 挤掉、`.DS_Store` 混入 → overview 顶层**目录优先排序 + 过滤 .DS_Store**；
> 2. 空 README（0 字节）渲染空块 → 空 excerpt 视为无 README；
> 3. grep 命中 300KB 单行文件时整行回灌 → 匹配行**围绕命中位置窗口截断**（240 字符 + 省略号）；
> 4. workspaceSymbol 空 query 三连坑：a) 曾被错误排除在预热之外；b) tsserver 对空 query **直接返回空**（预热/轮询无效）→ 退化为**打开文件逐个 documentSymbol 聚合**；c) kind/filePath 过滤在聚合前执行被绕过 → 过滤统一后置。

> 📚 **阅读前置**：如果对 LSP、ripgrep、fuzzy finder、call hierarchy、内存 vs 持久化索引、Reference 等概念不熟悉，先读 [Project Index 前置知识入门](learning/project-index-primer.md)。

提升大项目里 agent "找地方"的能力。**本版本经过对 Claude Code 与 opencode 两份参考实现的源码调研后重新定义 scope**：两者都**没有自建持久化符号索引**（无 SQLite、无 tree-sitter 重解析、无 embedding、无文件 watcher 全量监控），而是走"thin harness + external engines"路线——文件名/全文用 ripgrep，符号语义委托 LSP，自身只维护一份轻量内存文件路径索引。结论：自建符号数据库是过度设计，LSP server 本身就是最好的增量符号索引器。

### v1.1 已经做了什么（事实校正）

写 v1.2 scope 前必须先澄清：roadmap 早期版本把多个 LSP 能力算到了 v1.2 头上，但它们实际上已经随 **v1.1 LSP 集成**落地。盘点代码现状：

| 能力 | 状态 | 位置 |
|---|---|---|
| `lsp` 工具 9 op（hover/definition/references/implementation/incomingCalls/outgoingCalls/documentSymbol/workspaceSymbol） | ✅ v1.1 已完整实现 | [src/tools/lsp-tool.ts](src/tools/lsp-tool.ts) |
| workspaceSymbol 空结果预热（批量 didOpen + documentSymbol 踢醒 + 5s 轮询） | ✅ v1.1 已实现（且做得很重） | [src/tools/lsp-tool.ts](src/tools/lsp-tool.ts) |
| 诊断 push/pull 双通道、dedupe、edit/write 后自动注入 `<diagnostics>` 块 | ✅ v1.1 已实现 | [src/lsp/diagnostic.ts](src/lsp/diagnostic.ts)、[src/runtime/bootstrap.ts](src/runtime/bootstrap.ts) |
| ContentModified 重试 | ✅ **v1.2.0 已实现**（`-32801` 识别 + [500,1000,2000]ms 退避，在 client 内部重试——那是唯一能看到错误码的地方） | [src/project-index/diagnostics/lsp-retry.ts](src/project-index/diagnostics/lsp-retry.ts)、[src/lsp/client.ts](src/lsp/client.ts) |
| workspaceSymbol 空 query（列全部符号）+ kind 过滤 | ✅ **v1.2.0 已实现**（query 可空；kind 枚举映射 LSP SymbolKind；filePath 子串过滤；limit 默认 50 硬顶 200） | [src/tools/lsp-tool.ts](src/tools/lsp-tool.ts)、[src/lsp/formatter.ts](src/lsp/formatter.ts) |
| `typeDefinition` LSP op | ✅ **v1.2.0 已实现**（`textDocument/typeDefinition`，manager 扇出 + 工具 1-based 坐标） | [src/lsp/client.ts](src/lsp/client.ts)、[src/lsp/manager.ts](src/lsp/manager.ts) |
| 全项目诊断快照 system prompt 段 | ✅ **v1.2.0 已实现**（`<workspace_diagnostics>` 动态段：LRU 已投递 + 30s 节流 + 500ms 预算 + invalidate 跳节流，≤30 条 error） | [src/project-index/diagnostics/workspace-diagnostics.ts](src/project-index/diagnostics/workspace-diagnostics.ts)、[src/prompt/assembler.ts](src/prompt/assembler.ts) |
| 独立 `lsp_diagnostics` 查询工具 | ✅ **v1.2.0 已实现**（scope:file 主动同步等待 / scope:workspace 聚合快照，severity 过滤） | [src/tools/lsp-diagnostics.ts](src/tools/lsp-diagnostics.ts) |
| 内存文件路径索引 + `find_file` 工具 | ✅ **v1.2.0 已实现**（两阶段 git 收集 + walkFiles 兜底 + FNV-1a 采样签名 + 渐进构建；fzf 打分移植） | [src/project-index/](src/project-index/)、[src/tools/find-file.ts](src/tools/find-file.ts) |
| frecency / 最近文件 / mtime 排序 | ✅ **v1.2.0 已实现**（3 天半衰期指数衰减 + tanh 归一化；read/edit/find 命中回写；跨重建 retain） | [src/project-index/frecency.ts](src/project-index/frecency.ts)、[src/project-index/project-index-service.ts](src/project-index/project-index-service.ts) |
| `project_overview` 项目全貌工具 | ✅ **v1.2.0 已实现**（类型/语言/框架/入口/README/顶层/git/规模；静态 priority=60 compact 段 + 完整版工具；指纹检查刷新） | [src/project-index/overview/](src/project-index/overview/)、[src/tools/project-overview.ts](src/tools/project-overview.ts) |
| VSCode 活动编辑器 / 最近打开文件上下文 | ❌ **未实现**（留 v1.2.1，需要 host 注入活动编辑器信号） | — |
| grep 大文件假阴性 | ✅ **v1.2.0 已修复**（>200KB 文件改流式扫描：`createReadStream` 64KB 块 + readline，从断点续扫；二进制探测前置） | [src/tools/grep.ts](src/tools/grep.ts) |
| grep 结果相关性排序 | ❌ **未实现**（v1.2.1 rg-hybrid 时加） | — |
| Reference 跨项目挂载 + external_directory 权限 | ❌ **未实现** | — |

所以 v1.2 真正要做的，是在 v1.1 已有的 9 个 LSP op 和编辑后诊断之上，补齐 **"agent 没有 LSP 坐标时怎么找方向"** 的完整链路。这才是"项目导航"区别于"又加几个 LSP op"的地方。

### 设计目标：完整可实用，不做半成品

v1.2 的完成标准不是"加一个 find_file 工具"，而是 agent 在一个陌生大仓库里能做到：

1. **一眼看到全貌**：项目类型、主入口、README 摘要、模块结构、git 状态、当前在哪个文件工作。
2. **按名字秒定位文件**：fuzzy 文件名搜索，结果按 frecency + mtime 排序，不只是字符串匹配。
3. **按内容智能搜**：grep 结果带相关性排序和元信息，而不是一股脑返回 500 行。
4. **主动查全项目错误**：不用等编辑触发，agent 可以主动问"整个项目现在有哪些诊断问题"。
5. **跨项目参考**：把公司 SDK、文档库、monorepo 其他包作为只读引用挂进来，和本项目一样搜索/LSP。

### 五层项目导航

v1.2 提供从上到下五个粒度的导航能力。每一层都有独立工具、独立开关、独立价值，可以单独使用也可以组合。

```
┌─────────────────────────────────────────────────────┐
│  1. 项目全貌     project_overview / system 段        │  ← 看森林
├─────────────────────────────────────────────────────┤
│  2. 文件名导航   find_file（fzf + frecency）         │  ← 找树
├─────────────────────────────────────────────────────┤
│  3. 内容导航     grep 增强（相关性排序 + 元信息）     │  ← 找叶子
├─────────────────────────────────────────────────────┤
│  4. 符号/语义    lsp 9 op(v1.1) + diagnostics 工具  │  ← 看细胞
│                  + workspaceSymbol 增强 + retry      │
├─────────────────────────────────────────────────────┤
│  5. 跨项目       Reference（local + git）            │  ← 看邻林
└─────────────────────────────────────────────────────┘
```

---

### 第 1 层：项目全貌 `project_overview`

**问题**：agent 接到任务时对项目一无所知，只能自己 `ls` + `cat README` + `cat package.json` 摸索，浪费 3-5 个 tool call 和几千 token。

**方案**：新增 `project_overview` 工具 + 首次对话自动注入精简段。

**工具输出**（结构化文本，限 2KB 以内）：

- **项目类型**：检测 `package.json` / `go.mod` / `Cargo.toml` / `pyproject.toml` / `pom.xml` / `build.gradle` / `CMakeLists.txt` / `requirements.txt` / `Gemfile` 等标记，列出主语言和框架
- **主入口**：从 package.json `main`/`bin`、go.mod、Cargo.toml、README 标题等启发式提取
- **README 摘要**：读 README 前 30 行（标题 + 第一段），不整篇塞
- **模块结构**：顶层目录列表 + 每个目录一句话（如果有 README）；最多 12 个目录
- **git 状态**：当前分支、最近 5 条 commit、未提交改动数（`git status --short` 计数，不列具体文件）
- **规模**：文件总数、各语言文件数（按扩展名分组，top 5）
- **VSCode 活动上下文**（仅 VSCode 入口）：用户当前打开的文件、最近 3 个打开过的文件
- **Reference**：已挂载的引用目录列表（如果有）

**注入策略**：不是每轮都注入（会浪费 token），而是：

- 新会话第一轮：作为 system prompt 的一个 priority 段（类似 v0.12 memory 段），让 agent 开局就有方向
- 用户显式调用 `project_overview` 工具：返回完整内容
- 文件数量/git HEAD 变化时：标记缓存失效，下一轮重新注入
- 配置开关：`features.projectOverview`（默认 `true`）

**VSCode 活动上下文**是这一层独有的高价值信息——VSCode 扩展 host 能拿到 `vscode.window.activeTextEditor` 和 `vscode.window.visibleTextEditors`，这是 CLI/TUI 不可能知道的。agent 应该知道用户正在看哪个文件，因为那是最强的"用户现在关心什么"信号。

---

### 第 2 层：文件名导航 `find_file`（核心，对齐 Claude Code FileIndex）

新增顶层内核模块 `src/project-index/file-index/`（纯内存、零新依赖、零持久化）。

**数据源与双阶段构建**：

- 第一阶段（快）：`git ls-files --recurse-submodules` 直接读 `.git/index`，毫秒级返回 tracked 文件，立即构建可搜索索引
- 第二阶段（后台）：`git ls-files --others --exclude-standard` 补 untracked；git 不可用时兜底 `rg --files --hidden`
- 同时索引文件路径和所有父目录路径（让 `src/auth` 能匹配到目录本身）

**fzf 风格模糊打分算法**（抄 Claude Code `src/native-ts/file-index/`，纯 TS）：

- a-z 字符位图（Int32Array，O(1) 拒绝 ~89% 路径）
- 贪心 `indexOf` 扫描 + boundary（`/ \ - _ . 空格` 后首字符）/ camelCase / 连续匹配 / 首字符加分 + gap 惩罚
- smart case（全小写不敏感、含大写敏感）
- test 路径降权（`*.test.*` / `*.spec.*` / `__tests__/`）
- top-k 升序数组二分插入维护，避免全量排序

**frecency + mtime 排序**（这是 Claude Code FileIndex **没有**但 Warpcode 必须有的——它让搜索"懂你"）：

- 维护一个内存 Map `<path, { score: number, lastAccessed: number }>`
- 每次 agent 用 `read_file`/`edit_file`/`find_file` 命中某个文件，boost 该文件的 frecency 分
- 最终排序 = fuzzy 分 × 0.7 + frecency 加权 × 0.2 + mtime 新鲜度 × 0.1（具体权重在实现时调）
- 不持久化（重启从零积累），避免 SQLite/文件依赖
- 同样的 query "auth"，刚编辑过的 `src/auth/provider.ts` 排到 `docs/auth.md` 前面

**增量更新策略（不用 chokidar/fs.watch）**：

- `stat .git/index` 的 mtime 触发刷新（tracked 文件变化必改它）
- 5s 保底轮询（捕获 untracked 变化）
- FNV-1a 路径列表采样签名（每 N 条采样一条、总含末条）比较，签名相同跳过重建
- 刷新节流 5s
- **frecency 数据跨重建保留**（按路径 key merge，不因文件列表重建而丢失）

**渐进构建**：

- 每 256 条检查一次累计耗时，超 4ms `setImmediate` 让步事件循环
- `readyCount` 暴露已索引前缀，搜索可先返回部分结果
- `indexBuildComplete` 触发 UI 重跑最后一次搜索（partial → full）

**新工具 `find_file`**：

```jsonc
{
  "query": "auth svc",        // fuzzy 查询
  "limit": 20,                // 默认 20，硬上限 100
  "extension": ".ts",         // 可选：按扩展名过滤
  "directory": "src/",        // 可选：限定子目录
  "includeDirectories": false // 是否包含目录条目
}
```

返回结果带：路径、fuzzy 打分（内部用不暴露）、basename 高亮位置、mtime、是否 test 文件、最近是否被访问过。

VSCode 侧 @-提及补全直接复用同一份 FileIndex 实例（runtime host 暴露 search API 给 webview）。

**与 glob/grep 的分工**：

- `glob "**/auth.service.ts"` — 你知道确切模式
- `find_file "auth svc"` — 你只记得片段
- `grep "login" -t ts` — 你要搜内容

---

### 第 3 层：内容导航（grep 增强）

> ⚠️ 事实校正：当前 Warpcode 的 `grep` 工具**不是 ripgrep 包装**，而是纯 JS 实现——[src/tools/grep.ts](src/tools/grep.ts) 走 `workspace.walkFiles()` + 逐文件读入 + `RegExp.test()`。这带来两个问题：大仓库慢（单线程、每文件全量读），以及超过 `MAX_FILE_BYTES` 的大文件直接整文件跳过，会产生**假阴性**（agent 得到 "No matches found"，但匹配其实在文件后半截）。
>
> **版本归属**：假阴性是**正确性 bug**，不能留到体验打磨版——**v1.2.0 用纯 JS 流式扫描修掉**（`fs.createReadStream` + `readline`，不引入 rg，约 50 行局部改动）；**v1.2.1 再做 rg-hybrid** 解决性能和排序。这样 v1.2.0 发布时 grep 在大文件上不会骗 agent，即使 v1.2.1 延期也不影响正确性。

v1.2.1 把 grep 升级为 **rg-hybrid + 排序增强**：

**底层用 `@vscode/ripgrep` 打包 rg 二进制（不依赖用户机器、不运行时下载）**：

- `@vscode/ripgrep` 是微软发布的普通 npm 包，**不是 VSCode 扩展**，和 VSCode 运行时无关；包内直接带 win/darwin/linux 共 5 个平台的预编译 rg 二进制（darwin-arm64/x64、linux-arm64/x64、win32-x64），`require("@vscode/ripgrep")` 返回当前平台二进制路径，`child_process.spawn` 调用即可
- **两个发布物都打包它**：VSCode vsix 里带 `node_modules/@vscode/ripgrep/bin/`，npm 包 `dependencies` 里声明它（`npm install -g warpcode` 自动装）。CLI/TUI 入口同样能直接用，**不要求用户 `brew install ripgrep` 或开着 VSCode**
- **不采用 opencode 的"运行时从 GitHub 下载 rg"方案**：opencode 走 `which rg` → `~/.cache/opencode/bin/rg` → 首次使用时 GitHub Releases 下载三段式。这种方案在企业内网/离线/飞机上写代码时会失败（Warpcode 定位本地 agent，必须离线可用），还要自己维护 7 个平台下载 URL + 解压逻辑；`@vscode/ripgrep` 把这些都交给微软，VSCode 几亿用户在用、版本一致性有保障
- **系统 `rg` 作为可选优化**：若 `which rg` 返回的版本比包内新（或用户强制用系统版），优先用系统版；否则一律用包内二进制（行为可预测、不被用户系统上的旧 rg 坑）
- **JS 回退保底**：`require("@vscode/ripgrep")` 失败（罕见，如二进制被杀毒删、平台不在包内）时回退到 v1.2.0 已修好的纯 JS 流式实现，grep 不报错
- 参数走 arg 数组 spawn（不拼 shell 字符串，防注入）；rg 退出码 0/1/2 分别是有匹配/无匹配/错误，只有 2 才当错误
- JS 正则支持反向引用等 Rust regex 不支持的特性：rg 因正则语法报错时自动回退到 JS 实现，两种语法都覆盖
- 用 `rg --json` 流式解析结构化结果（行号/列/文件 mtime/是否二进制），不把整个输出读进内存

**在 rg 结果上加排序和元信息**：

- **mtime 排序**：最近修改的文件里的匹配排前面（对齐 Claude Code GrepTool）
- **匹配密度加权**：同一文件里匹配次数越多越靠前（但每文件结果截断到 top 5 行）
- **源码 > 测试 > 配置 > 文档**：文件类型优先级加权（`.ts` > `.test.ts` > `package.json` > `README.md`）
- **结果截断提示**：超过 head_limit 时告诉 agent "还有 N 条结果被截断，用更具体的 pattern 或加 path/glob 过滤"
- **保留现有工具参数**（pattern/path/include），并新增 globs/type/context/head_limit 透传给 rg
- **grep 也走 FileIndex 的 frecency**：agent 最近读过的文件里的匹配排前面

工具描述更新：明确建议 agent "大范围搜索先 `files_with_matches` 看哪些文件命中，再针对性 content 模式读上下文"，避免一次拉几百行。

---

### 第 4 层：符号/语义导航（LSP 补强）

v1.1 已经实现 9 个 LSP op，这里补三个明显缺口：

**4.1 独立 `lsp_diagnostics` 工具**

现在诊断只能被动等 edit/write 触发。新增主动查询：

```jsonc
{
  "scope": "workspace",        // "workspace" | "file"
  "filePath": "src/auth.ts",   // scope="file" 时必填
  "severity": "error"          // "error" | "warning" | "all"，默认 error
}
```

- `scope=workspace` 时遍历所有活跃 LSP server，拉取当前已推送的诊断快照（被动缓存的，不主动发 `workspace/diagnostic`，那是 LSP 另一个重型协议）
- 这让 agent 能在做"修复所有类型错误"这类任务时主动拿到全项目错误清单，而不必先改一个文件触发
- 返回带总数、按文件分组、Error 优先

**4.2 全项目诊断 system prompt 段**

在 `lsp_diagnostics` 工具基础上，每轮（或每 N 轮，节流）把**当前 workspace 未解决的 error 级诊断摘要**作为独立 system prompt 段注入：

- 格式：`<workspace_diagnostics>` 段，最多 30 条，按文件分组
- LRU 跨轮去重（已告诉过 agent 的错误不重复说），文件被编辑后清除该文件的已投递记录
- 默认开关 `features.lspDiagnostics`（已有）
- **这段不阻塞 turn**：诊断拉取有 500ms 超时，拉不到就跳过本轮，绝不拖慢 agent
- 这就是原 roadmap B 项的"全项目诊断聚合"，但基于 v1.1 已有的 push/pull 机制做，而不是另起炉灶

**4.3 `workspaceSymbol` 增强**

- 去掉"query 必填"限制：空 query 返回所有符号（分页，默认 50，硬上限 200），让 agent 能"浏览"项目符号
- 加 `kind` 过滤参数（class/interface/function/method/variable/constant/struct/enum）
- 加 `filePath` 过滤（只搜某文件/目录的符号）
- 保留 v1.1 已有的 warmup 逻辑（那次空结果预热是实战踩坑出来的，不要丢）

**4.4 `typeDefinition` 新 op**

加 `textDocument/typeDefinition`：跳到符号的类型定义（TS 的 `interface Foo`、Python 的类型注解目标等）。和 `definition` 并列，实现量极小（manager 加一个方法 + tool switch 加一个 case）。

**4.5 ContentModified 自动重试**

LSP 错误码 -32801（server 正在索引、结果过时）指数退避重试最多 3 次（500ms → 1s → 2s）。所有 LSP 请求统一走这个重试包装，不是每个 op 单独写。

**明确不做**：`rename`/`codeAction`/`formatting` 等写操作（留 v1.4，需要和 edit_file/diff 整合）；LSP server catalog 扩量（留 v1.3 插件）。

---

### 第 5 层：跨项目 Reference（对齐 opencode）

让 agent 能只读访问当前 workspace 之外的目录或远程 git 仓库（公司内部 SDK、monorepo 其他包、上游依赖源码、文档库），不必把它们塞进 workspace。

**配置**（`warpcode.jsonc` 新增 `references` 段）：

```jsonc
{
  "references": {
    // 字符串简写（本地路径，无 description，agent 不主动可见）
    "docs": "../shared-docs",
    // 本地目录（完整形式）
    "sdk": {
      "path": "../company-sdk",
      "description": "公司内部 SDK 源码，排查 SDK 行为时参考"
    },
    // 远程 git 仓库：推荐写完整 URL，任何 host 都能用
    "design-system": {
      "repository": "https://github.com/company/design-system.git",
      "branch": "main",
      "description": "设计系统组件实现"
    },
    // GitHub owner/repo 简写（等价于 https://github.com/company/internal-lib.git）
    // 仅对 github.com 生效；GitLab/Bitbucket 等必须写完整 URL
    "internal-lib": {
      "repository": "company/internal-lib",
      "branch": "main"
    },
    // SSH 格式也支持
    "infra": {
      "repository": "git@github.com:company/infra.git",
      "branch": "main"
    }
  }
}
```

`repository` 字段接受四种格式，按 opencode 已验证的解析规则：完整 HTTPS/SSH URL（任意 host）、`github:owner/repo`、`owner/repo`（默认 github.com）、`git@host:path` SCP 格式。

**物化与缓存**：

- 本地引用：直接路径解析
- Git 引用：clone/fetch 到 `~/.warpcode/repos/<host>/<path-segments>[@<percent-encoded-branch>]`
- 启动时后台 `refresh: true`（fetch + hard reset 到 origin/<branch>，newest-wins），按路径 flock 防并发
- 校验 origin URL 防串仓；不自动下载 LSP 二进制
- 关 reference 时**不删缓存**（重开免 clone）

**权限模型**：新增 `external_directory` 权限类别（与文件读写/bash/网络/LSP 平级）。

- reference 目录以 `<absDir>/*` glob 自动加入 allow 列表
- read/grep/glob/find_file/lsp 工具统一做 workspace + reference 根的 containment check，命中白名单免审批
- edit/write/bash 对 reference 目录**默认拒绝**（只读，未来可加开关）
- Reference 目录也纳入 FileIndex 数据源和 LSP touchFile 范围，agent 能像搜本项目一样搜引用目录

**路径语法：`@<ref>/<path>`（避免与 workspace 路径冲突）**

reference 路径**必须**带 `@<name>/` 前缀，不能直接写 `sdk/src/auth.ts`——后者会被解析成 workspace 内相对路径，若 workspace 恰好有同名目录会错误命中：

```
read_file("@sdk/src/auth.ts")               ← reference
read_file("@design-system/src/Button.tsx")  ← 远程 reference
grep({ pattern: "login", scope: "reference:sdk" })   ← 只搜 sdk
grep({ pattern: "login", scope: "all" })             ← workspace + 所有 reference
```

`resolveSafePath` 先匹配 `@name/` 前缀，找不到 reference 名字直接报错（不 fallback 到 workspace）；搜索结果中来自 reference 的路径也带 `@ref/` 前缀返回，保证 agent 拿到的路径可直接复用。

**模型可见性**：

- 只把**带 description 的 reference** 作为 `<available_references>` system prompt 段注入（name + description + 路径语法示例）
- 无 description 的引用权限上可访问但不主动提示，避免污染上下文
- `hidden` 字段预留，本期不参与过滤（与 opencode 一致）

**开关**：`features.references`（默认 `false`，本版本标为实验性，但作为 v1.2 正式交付项，不是可砍的补丁）。

---

### 版本拆分

v1.2 scope 较大，拆成三个递进版本发布。**每个版本独立可交付、可验收、可关闭**，不做"全部做完才发布"的大爆炸。

#### v1.2.0 — 核心导航（必做，约 3-4 周）

- ✅ 第 2 层：FileIndex + `find_file`（含 frecency/mtime/过滤）
- ✅ 第 4 层：`lsp_diagnostics` 工具 + 全项目诊断 system prompt 段 + ContentModified 重试 + typeDefinition + workspaceSymbol 增强
- ✅ 第 1 层的**基础版**：`project_overview` 工具（项目类型、README 摘要、目录结构、git 状态），暂不含 VSCode 活动编辑器上下文
- ✅ 全部功能开关与热切换
- 🐛 **第 3 层正确性 hotfix**：修复 [src/tools/grep.ts](src/tools/grep.ts) 大文件假阴性——超过 `MAX_FILE_BYTES` 的文件不再整文件跳过，改用 `fs.createReadStream` + `readline` 逐行流式扫描（仅修正确性，不引入 rg，不做排序；rg-hybrid + 排序留 v1.2.1）

**验收**：agent 在一个陌生 TS/Python/Go 中型仓库里，首轮就能说清项目结构；能 `find_file` 模糊定位；能主动查全项目错误；关掉任意功能核心 agent loop 照常工作。

#### v1.2.1 — 体验打磨（约 1-2 周）✅ 已完成（见 [v1.2.1-search-personalization.md](stages/v1.2.1-search-personalization.md)）

- ✅ 第 3 层：grep rg-hybrid 化（**新增 `@vscode/ripgrep` 依赖**——VSCode 扩展（vsix）和 CLI/TUI（npm 包）两种发布物都打包跨平台 rg binary；系统 `rg` 作为可选优先项排在最前，`require` 失败回退 v1.2.0 纯 JS 流式；包名虽然带 `@vscode/` 前缀，但本质就是 ripgrep 的 Node binding，CLI/TUI 同样能用、性能同样收益；大文件正确性 v1.2.0 已修，本版解决**性能与排序**）+ 结果排序（mtime/密度/类型/frecency + 截断提示）
- ✅ 第 1 层增强：VSCode 活动编辑器 + 最近打开文件上下文（VSCode 入口专属，CLI/TUI 降级）+ 输入框上方"活动编辑器"指示器（设置页可关）
- ✅ frecency 信号扩展：`read_file`/`edit_file`/grep 命中都 boost
- ✅ VSCode @-提及补全接入 FileIndex（`@` 触发 + 键盘/鼠标选择 + IME 防误触）
- ✅ `project_overview` 的 git 最近 commits（结构化 shortHash/subject/dateISO）和语言占比（languageRatios）

**验收**：搜索结果"懂用户"——最近编辑/访问的文件排前面；VSCode 里 agent 知道用户在看哪个文件；grep 不再返回无优先级的几百条。

#### v1.2.2 — Reference 跨项目（约 1-2 周）✅ 已完成

- ✅ 第 5 层全部：local + git reference、external_directory 权限、git 缓存、prompt 段
- ✅ reference 目录接入 FileIndex 和 LSP（multi-root workspaceFolders）
- ✅ VSCode FeaturesTab.ReferenceSection 管理 UI（加/删/刷新/看状态徽标）
- ✅ 完整文档：使用场景、权限模型、安全说明（[configuration.md](usage/configuration.md#references)、[references.md](usage/references.md)）

**验收**：配置 `references` 后，agent 能透明搜索和 LSP 查询引用目录；reference 目录不可写（任何 PermissionMode 包括 bypassPermissions 硬 deny）；关掉 `features.references` 后白名单和 prompt 段立即消失，git 缓存保留（`~/.warpcode/repos/`）。

> 这个顺序保证：即使 v1.2.1/v1.2.2 因为任何原因延期，v1.2.0 本身就是一个完整、实用、不半成品的"项目导航"版本。Reference 不被砍，只是排到第三个小版本做扎实。

### 功能开关与热切换（运行时生效，不重启）

**定位原则：v1.2 所有能力都是 harness 的加强项，不是必需品。** 关掉任意一项后，agent loop、LSP 主流程、文件读写、bash 等核心能力照常工作。用户在 VSCode 设置页"功能"tab（v1.1.1 已建立）随时开关，**不重启 runtime、不重载扩展、不重建 LSP server 进程**，下一轮模型对话立即生效。

**flag 清单**（都挂在 v0.21 已建立的 `config.features` 段下）：

| Flag | 默认 | 控制范围 | 版本 |
|---|---|---|---|
| `features.projectIndex` | `true` | FileIndex + `find_file` + frecency | v1.2.0 |
| `features.projectOverview` | `true` | `project_overview` 工具 + 首轮注入 | v1.2.0 |
| `features.lspDiagnostics` | `true` | `lsp_diagnostics` 工具 + workspace 诊断段（v1.1 已有的编辑后诊断不受此开关控制） | v1.2.0 |
| `features.references` | `false`（实验性） | Reference 全部 | v1.2.2 |

grep 增强不加独立开关（它只是结果排序优化，不改变能搜到什么；如果排序出问题，agent 仍能拿到完整结果）。

所有 flag 都支持 `WARPCODE_DISABLE_*` 环境变量兜底，与 v0.21 命名约定一致。

**热切换机制**（复用现有基础设施，不新造）：

1. **配置变更经 `src/runtime/config.ts` facade**——VSCode 设置页用 `updateConfigField`（jsonc-parser 字段级 patch）；facade 发出 `configChanged` runtime 事件（新增），payload 只含变更字段路径。
2. **各模块实现 `Disposable` + `applyConfig(prev, next)`**——收到事件自行 diff 决定 start/stop。FileIndex、ProjectOverviewService、LspDiagnosticRegistry、ReferenceService 四个模块独立。
3. **工具列表天然热切换**——`assembleModelInput()`（v0.11）每轮重新读已注册工具，flag 关了下轮 tool list 自然消失。正在执行的工具跑完不打断（v0.19 turn 互斥语义）。
4. **System prompt 段热刷新**——overview/diagnostics/reference 段都挂 static system prompt，按 v0.13 已有的"每 model round 刷新"模式重组，当前对话立即生效。
5. **LSP server 生命周期不动**——v1.2 所有 LSP 增强都在 client 侧，不重启 server、不重新 initialize；关 `features.lspDiagnostics` 只是 client 不再主动查/注入诊断。
6. **VSCode 反馈**——通过 `statusChanged` / 新增 `featureToggled` 事件让 UI 即时反映（FileIndex 是否在索引、诊断数量、reference 数量），不弹模态、不要求重载。

**验收场景**：

- 大仓库 FileIndex 占内存过高 → 关掉 `features.projectIndex` → 定时器立即停、内存可回收、agent 仍能用 glob/grep。
- 诊断段太吵 → 关掉 `features.lspDiagnostics` → 下条消息起不注入 workspace 段，但编辑后诊断（v1.1 能力）继续工作。
- 关 `features.projectOverview` → 首轮不再注入全貌，但 `project_overview` 工具也消失（不只是不注入）。
- Reference 关闭 → 白名单/prompt 段消失、refresh 停止、缓存保留；重开无需重 clone。
- 任意开关关→开 → 30s 内对应能力可用，无需重启。

### 明确不在 v1.2（非目标）

- ❌ 自建持久化符号索引（SQLite / leveldb / 自定义索引文件）——LSP server 自带更准的增量索引。
- ❌ tree-sitter / ctags 自建跨语言符号解析——质量远低于 LSP，重复造轮子。
- ❌ embedding / 向量搜索 / RAG——词汇搜索 + 符号跳转覆盖 95% 场景，ROI 低；未来有强自然语言搜索需求时作为独立工具加，不进 v1.2。
- ❌ chokidar/fs.watch 全量文件监控——`.git/index` mtime + 5s 轮询已足够。
- ❌ 跨语言统一符号库 / 全局 call graph 持久化——LSP 各管各的，call hierarchy 现场算。
- ❌ LSP `rename` / `codeAction` / `formatting` 等写操作——留 v1.4。
- ❌ LSP server catalog 长尾扩量——留 v1.3 插件系统。
- ❌ completion、incremental text sync、HTTP transport。
- ❌ frecency 持久化（重启从零积累，刻意不持久化，避免一致性成本）。

### 参考实现对照

| 能力 | Claude Code | opencode | v1.2 取舍 |
|---|---|---|---|
| 文件路径索引 | `src/native-ts/file-index/` 自写 fzf 打分，纯内存 | FFF（Bun native）/ ripgrep + fuzzysort | **抄算法不抄依赖**：FileIndex 打分算法移植 Claude Code，但加 frecency/mtime 排序（两者都没有，Warpcode 增强） |
| 全文搜索 | ripgrep，按 mtime 排序 | ripgrep --json | v1.2.0：纯 JS 流式修大文件假阴性；v1.2.1：`@vscode/ripgrep` 打包二进制（vsix + npm 包都自带，不用运行时下载，不走 opencode 的 GitHub 按需下载路线）+ JS 回退 + 排序增强（mtime/密度/类型/frecency） |
| LSP 工具 | 9 op（含 call hierarchy） | 9 op（同构） | v1.1 已对齐 9 op；v1.2 加 typeDefinition + diagnostics + workspaceSymbol 增强 + retry |
| 诊断推送 | `LSPDiagnosticRegistry` + attachment + LRU 去重 | `lsp.touchFile` 主动等待 | **抄 Claude Code**：v1.1 已有 edit 后注入，v1.2 补主动查询 + workspace 段 |
| 增量更新 | `.git/index` mtime + 5s 轮询 + FNV 签名 | FFF watcher / rg 兜底无增量 | **抄 Claude Code** |
| 项目全貌 / 活动编辑器 | ❌ 无独立工具（靠 agent 自己 ls） | ❌ 无 | **Warpcode 新增**：v1.2 的差异化项，VSCode 活动上下文是独有优势 |
| 跨项目引用 | ❌ 无 | ✅ Reference + external_directory | **抄 opencode**（v1.2.2） |
| frecency 排序 | ❌ FileIndex 无（只有 test 降权） | FFF 内置但 opencode 没启用 frecency DB | **Warpcode 新增**：内存 frecency，不持久化 |
| 持久化 | 全内存 + LSP 进程内 | SQLite 只存会话/凭据 | 跟：代码索引不持久化 |
| Symbol 注入 prompt | ❌ 按需 | ❌ 按需（仅 @单行扩展范围） | v1.2 只注入诊断摘要段，不预注入符号 |

### 设计原则

- **薄 harness**：导航能力是"缓存 + 打分 + 编排"，不重新实现语言分析；LSP 是符号唯一真相源。
- **零新 native 编译依赖**：FileIndex/frecency/project-overview 纯 TS；git 作为外部进程（v1.1 已有 shell 抽象）；ripgrep 通过 `@vscode/ripgrep` 以预编译二进制形式随 vsix 和 npm 包一起分发（微软维护、跨平台、离线可用，不走运行时下载），系统 `rg` 仅作为可选优先项，require 失败回退纯 JS 流式 grep；不引 SQLite、不引 tree-sitter、不引 native fuzzy 库。
- **惰性 + 渐进**：不阻塞启动，不预读文件内容（除 README 前 30 行），搜索可先返回部分结果。
- **每层都可独立关闭**：五层导航 + 四个 flag，关掉任意层核心 agent loop 照常工作。
- **排序要"懂用户"**：frecency + mtime + 文件类型优先级，让最可能要找的东西排最前，而不是字典序。
- **利用 VSCode 独有信号**：活动编辑器是 CLI 没有的上下文，v1.2.1 要把它喂给 agent。
- **与 v1.1 互补而非替代**：v1.1 是"实时显微镜"，v1.2 是"全局地图"，共用同一套 LSP 工具和 runtime 事件。

## v1.3 Plugin System

让社区扩展 Warpcode。本地插件、自定义 tool/skill/hook、插件清单与权限、插件生命周期管理。

**承接的 LSP 能力**：插件可以向 v1.1 建立的 server catalog **贡献 LSP server 条目**（带扩展名匹配、root 发现、spawn 命令、初始化选项），让社区语言/小众语言无需改 Warpcode 内核即可获得语义支持；插件声明的 server 与内置 catalog 走同一套 spawn 去重、权限、超时和沙箱（v1.6）通道。

为什么放 MCP 之后：MCP 已经是"外部工具"的标准方式，plugin 是更深层的扩展（自定义技能、hook、界面）。没有前面的基础，插件系统会设计歪。

## v1.4 IDE Integration 深化

v0.18 已有基础版（侧边栏 chat + 会话历史 + 权限审批 + bash 终端集成），v1.4 做深化：diff apply（直接在编辑器应用 diff）、selection context（把选中代码带入对话）、diagnostics context（结合编辑器诊断信息）。

**承接的 LSP 能力——从只读语义迈向写操作**：

- `rename`：调用 server 的 `textDocument/rename`/`prepareRename`，拿到 `WorkspaceEdit` 后经现有的 edit_file 管线应用——生成 diff preview、过 PermissionGate、支持跨文件修改的原子应用与回滚。
- `codeAction` / quickfix：`textDocument/codeAction` 获取修复动作，其中能产生 `WorkspaceEdit` 的部分同样走 edit_file/diff preview/确认链；命令类 action（server 要求执行命令）暂不执行或交 bash 通道。
- `formatting`：`textDocument/formatting`/`rangeFormatting` 返回的 `TextEdit[]` 经 diff preview 应用，可与 hooks 的 afterFileWrite 格式化职责划清边界。

这些写操作之所以不放在 v1.1：它们返回的 `WorkspaceEdit` 必须与 Warpcode 的编辑/审批/diff 管线深度整合，是"用着爽 + 需要稳"的能力，建立在 v1.1 只读语义层稳定之上。

为什么放后面：基础版已经能用，深化是"用着爽"不是"必须有"；每一项都和编辑器深度耦合，工作量大但感知不强，ROI 递减。

## v1.5 Advanced Agent Orchestration

复杂 agent 协作：多 subagent、reviewer/test/planner/verifier 角色、工作流编排。

> 📌 v0.15 已实现只读并行 subagent（主 agent 调度多个只读子 agent 并行探索、隔离上下文、只回传摘要）。v1.5 剩余工作：更多 agent 形态（reviewer/planner/verifier）、跨 agent 工作流编排、可写子 agent。

为什么放后面：单 agent 能力先拉满再谈协作，否则多个弱 agent 加起来还是弱。

## v1.6 Security Hardening / OS-level Shell Sandbox

v1.x 最后一步——安全加固。为 bash 提供系统级隔离（Linux/WSL2 用 bubblewrap / macOS 用 Seatbelt sandbox-exec / Windows 用 Job Object），workspace-only 文件系统视图、默认禁网、临时 HOME、CPU/memory/process 限制、进程树隔离。

**承接的 LSP 能力**：把 v1.1 起 spawn 的 **LSP server 子进程一并纳入沙箱**——某些 language server（rust-analyzer、gopls、sourcekit 等）会联网查依赖、触发构建、写缓存，需要与 bash 同等的文件系统视图约束和网络限制；catalog 中按 server 声明是否需要网络/文件系统外访问，默认收紧。

> 📌 v0.6.2 的 bash-risk 分类 + PermissionGate 已经能防 90% 的误操作，属于"实用级"安全。v1.6 是"产品级"加固，跨平台差异巨大、工程量极大，没有大量真实用户之前做是提前优化。

参考 Claude Code 实践：Linux/WSL2 用 bubblewrap（bwrap）做命名空间隔离、macOS 用 Seatbelt（sandbox-exec）、本地 socket 代理管控沙箱网络。

## v2.0 Local Coding Agent（稳定总和）

v0.x + v1.x 所有核心能力的稳定总和：agent loop + 文件读写编辑 + bash + 权限系统 + session resume + context manager + project instructions + auto-memory + skills + hooks + subagent + 多 provider 多模型（v0.21）+ MCP + LSP + 插件系统 + 沙箱加固。第一个真正意义上的产品级主版本。

---

# 个人学习顺序

建议个人实现时严格按以下顺序推进：

```text
1.  Streaming Chat（v0.1）
2.  Manual Tool Loop（v0.2）         ← 最重要，不要跳过
3.  read_file（v0.2 内置）
4.  grep / glob / list_files（v0.3）
5.  edit_file / write_file（v0.4）
6.  Permission Gate（v0.5）
7.  bash（v0.6）
8.  test verify loop（v0.6）
9.  web search / fetch（v0.6.1）
10. bash safety hardening（v0.6.2）
11. session persistence（v0.7）
12. context manager（v0.8）
13. todo（v0.9）
14. git workflow（v0.10）
15. project instructions（v0.11）    ← 项目指令文件（AGENTS.md）
16. auto-memory（v0.12）            ← AI 自主跨会话记忆
17. skills（v0.13）
18. hooks（v0.14）                  ← 生命周期扩展点
19. subagent（v0.15）               ← 只读并行子 agent
20. TUI（v0.16）
21. plan mode（v0.16.1）
22. 开源可用版本（v0.17）
23. VSCode 扩展（v0.18）           ← 主要界面
24. Turn 生命周期与可中断执行（v0.19）
25. Skill Packages（v0.20）
26. 配置系统重构 + 多 provider 多模型（v0.21）
27. MCP（v1.0）                     ← 杠杆最高，最先做
28. LSP 集成（v1.1）
29. Project Index（v1.2）
30. Plugin System（v1.3）
31. IDE Integration 深化（v1.4）
32. Agent Orchestration（v1.5）
33. OS-level shell sandbox（v1.6）  ← 最后加固
```

**不要跳过第 2 步（Manual Tool Loop）。** 这是整个项目最重要的学习节点。

> 📌 截至 v1.0，第 1–27 步均已实现（v0.21 配置系统重构、v1.0 MCP 已完成）；v1.1（LSP 集成）规划中，之后继续 v1.2 → v2.0 稳定版。

# 每个阶段的学习产物

为了让项目真正服务学习，建议每个版本都写一篇短文档：

```text
docs/notes/
  001-streaming-chat.md
  002-manual-tool-loop.md
  003-tool-registry.md
  004-permission-gate.md
  005-context-manager.md
  006-session-persistence.md
  007-memory.md
  008-skills.md
  009-subagent.md
```

每篇回答三个问题：

```text
1. 这个模块解决什么问题？
2. 我是怎么实现的？
3. 实现过程中发现了什么坑？
```

# 最重要的建议

不要把 Warpcode 的第一目标设为"做一个很好用的 Claude Code 替代品"。

Warpcode 的第一目标应该是：

> 用渐进式方式，把 coding agent harness 的核心机制全部亲手实现一遍。

只要按这个路线推进，哪怕每个模块第一版都很薄，这个项目也会非常有价值。因为它会完整覆盖一个 coding agent 从输入、推理、工具、权限、上下文、记忆、会话到扩展的全链路。
