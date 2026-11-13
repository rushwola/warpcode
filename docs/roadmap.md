> 当前状态：v1.2.2 已完成（v0.0 ~ v1.2.2 全部落地）。v1.x 已冻结，后续全面转向 v2.0 经络式 Harness 架构，详见 [roadmap-v2.md](roadmap-v2.md)。

# Warpcode 产品迭代规划

Warpcode 采用渐近式迭代路线：每一阶段只解决一个核心问题，每一阶段都能运行、验证。

- **本文档（roadmap.md）**：版本总览，每个版本要做什么、不要做什么。
- **`docs/stages/vX.Y-*.md`**：已规划/已完成版本的详细实现规格（设计决策、代码示例、验收场景），实现前再读。
- **`docs/philosophy.md`**：设计哲学与核心取舍，所有版本的设计都应服从它。

## 总体原则

1. 先跑通闭环，再增强体验
2. 先实现最小机制，再做工程抽象
3. 先单 agent，再 subagent
4. 先本地 CLI，再 TUI / IDE
5. 先人工确认，再自动化
6. 每个版本都要能被真实使用和验证
7. 借鉴成熟 harness 的设计思想，但不复制其复杂度

---

## v0.x 核心迭代

| 版本 | 名称 | 状态 | 一句话 |
|---|---|---|---|
| v0.0 | 项目初始化 | ✅ | 最小工程骨架 |
| v0.1 | Chat Runtime | ✅ | 流式对话 CLI |
| v0.2 | Manual Tool Loop | ✅ | 手写工具调用循环（最重要） |
| v0.3 | Workspace Read Agent | ✅ | 只读代码理解（read_file/list_files/glob/grep） |
| v0.3.1 | Provider Cleanup | ✅ | 收敛模型创建入口到工厂函数 |
| v0.4 | File Edit Agent | ✅ | 最小代码修改（edit_file/write_file + diff preview） |
| v0.5 | Permission Harness | ✅ | 权限系统（allow/confirm/deny + two-phase + 五种模式） |
| v0.6 | Bash & Test Runner | ✅ | 命令执行与 verify loop |
| v0.6.1 | Web Search & Fetch | ✅ | 受控网络检索（web_search/web_fetch，可选） |
| v0.6.2 | Bash Safety Hardening | ✅ | 五级风险分类 + ShellProvider + secret 脱敏 |
| v0.7 | Session Persistence | ✅ | JSONL + resume + replay + crash recovery |
| v0.8 | Context Manager | ✅ | token 估算 + API round 分组裁剪 + 工具结果压缩 |
| v0.9 | Plan & Todo | ✅ | update_todo + 独立 system 消息注入 + CLI 展示 |
| v0.10 | Git Workflow | ✅ | read_only 自动放行 + git 专项护栏 + gh 能力检测 |
| v0.11 | Project Instructions | ✅ | AGENTS.md 自动加载 + 认知架构目录重构 |
| v0.11.5 | Agent Runtime | ✅ | Harness 对外契约层（AgentRuntime + typed events） |
| v0.12 | Auto-Memory | ✅ | 项目本地四分类记忆 + write_memory 强制确认 |
| v0.13 | Skills | ✅ | 两层渐进披露 + 内置/项目技能 |
| v0.14 | Hooks | ✅ | 八类生命周期钩子 + hooks.json + 信任确认 |
| v0.15 | Read-only Subagent | ✅ | 只读并行子 agent + 摘要回传 |
| v0.16 | TUI 重新设计 | ✅ | 基于 Ink 重写终端界面 |
| v0.16.1 | Plan Mode | ✅ | 只读规划模式（plan 作为第五种 PermissionMode） |
| v0.17 | 开源可用版本 | ✅ | doctor/preflight/Windows shell/文档套件 |
| v0.18 | VSCode 扩展入口 | ✅ | 把 Warpcode 带进 VSCode（**主要界面**） |
| v0.19 | Turn 生命周期 | ✅ | TurnController 单 turn 互斥 + AbortSignal 全链路 + 中断重发 |
| v0.20 | Skill Packages | ✅ | 多文件技能包 + manifest 启动索引 + 复用 read_file |
| v0.21 | 配置系统重构 | ✅ | warpcode.jsonc + auth.json + 多 provider/模型 |

### v0.0 项目初始化

- **做**：README、MIT License、技术栈说明、项目原则、TypeScript/Node.js 工程初始化（npm/tsconfig/vitest）、基础目录结构
- **不做**：任何 agent 能力

### v0.1 Chat Runtime

- **做**：CLI 输入、模型 API 调用、streaming 输出、基础 session log、API key/model 配置读取、基础错误处理
- **不做**：tool use、文件操作、bash、memory

### v0.2 Manual Tool Loop ⚠️ 最重要

- **做**：ToolDefinition/ToolResult/ToolRegistry/ToolExecutor、Workspace 抽象 + path safety、LlmMessage/tool use 协议、手写最小 agent loop（最大循环次数保护）、callbacks 解耦 CLI IO、第一个工具 `read_file`
- **不做**：文件编辑、权限、bash（这些都是后续阶段）

### v0.3 Workspace Read Agent

- **做**：`read_file` / `list_files` / `glob` / `grep` 四个只读工具、workspace root 管理、path safety、文件大小限制、工具结果截断
- **不做**：修改文件、执行命令、自动修复

### v0.3.1 Provider Cleanup

- **做**：新增 `createLlmProvider` 工厂函数，CLI 不再直接 `new OpenAICompatibleProvider`
- **不做**：第二个 provider、registry（单 provider 阶段不引入）

### v0.4 File Edit Agent

- **做**：`edit_file` / `write_file`、diff preview、edit 前必须 read、staleness check、用户确认后写入
- **不做**：bash、自动测试、自动提交

### v0.5 Permission Harness

- **做**：PermissionPolicy、PermissionDecision、PermissionGate（工具调用前统一决策）、two-phase tool API（prepare → confirm → commit）、PermissionMode（default/dontAsk/acceptEdits/bypassPermissions）、抽象 AskUser 交互边界、`.warpcode/config.json` 配置文件
- **不做**：plan mode（v0.16.1）、AI 权限分类器、完整 bash sandbox、MCP permission

### v0.6 Bash & Test Runner

- **做**：`bash` tool、timeout、stdout/stderr capture、非零退出码不视为错误、长输出截断、command permission、失败后继续修复
- **不做**：完整 shell sandbox、自动 git push、外部网络自动放行

### v0.6.1 Web Search & Fetch

- **做**：`web_search` / `web_fetch` 工具、搜索 provider 抽象（首发 Tavily）、网络 timeout、结果截断、tool result metadata、permission gate 集成、防止本地代码/secret 外泄、外部内容防 prompt injection
- **不做**：登录态抓取、JS 渲染、大规模爬取、深度研究 agent（**不配置不注册**）

### v0.6.2 Bash Safety Hardening

- **做**：五级风险分类（read_only/test_or_build/workspace_write/network_or_external/dangerous）、ShellProvider 抽象、固定 cwd、环境变量白名单、输出 secret 脱敏、超时清理进程树、危险命令默认拒绝、识别常见网络命令、tool result metadata 记录风险
- **不做**：容器/VM 隔离、package manager postinstall 隔离（这是 v1.6 OS-level sandbox）

### v0.7 Session Persistence

- **做**：JSONL transcript（`.warpcode/sessions/*.jsonl`）、独立 session metadata（`.meta.json`）、`session list` / `resume` / `replay` 子命令、启动时"继续上次会话"提示、crash recovery（全局 `currentSessionId` 指针）
- **不做**：session_end 事件或 active/ended 状态（resume 对所有会话一视同仁）

### v0.8 Context Manager

- **做**：token 估算（字符数 ÷3 ×1.15）、按 API round 分组裁剪（以 assistant.message.id 为边界，保留 System Prompt + 最近 10 个 round）、工具结果压缩（头+尾+省略标记）、阈值策略（安全/警戒/危险）
- **不做**：summary message（有损压缩复杂度高）、todo/plan 保护（关键词识别不可靠，留给 v0.9 结构化方案）

### v0.9 Plan & Todo

- **做**：结构化 TodoState（完全覆盖式）、`update_todo` 工具（原子替换）、独立 system 消息注入（保护 prompt caching）、CLI 实时展示（复选框）、resume 反向扫描恢复、全部完成自动清空、`WARPCODE_DISABLE_TODO=1` 开关
- **不做**：Plan Mode（v0.16.1）、Todo 持久化路径（messages 中 tool_call 天然记录）

### v0.10 Git Workflow

- **做**：read_only bash 自动放行、git 精细风险分级（dangerous 硬拒绝 / force-confirm 绕过 bypassPermissions / workspace_write 普通确认）、git/gh 子命令专项护栏、`bash` 工具 description 引导流程（不膨胀 System Prompt）、`gh` CLI 渐进启用（bootstrap 检测 `gh --version` + `gh auth status`）、不做自动 push
- **不做**：独立 git 工具（全部走 bash）、不引入 git 专用 SDK

### v0.11 Project Instructions

- **做**：启动时按 AGENTS.md → CLAUDE.md → .cursorrules → .github/copilot-instructions.md 优先级链加载，支持父目录级联 + 全局 `~/.warpcode/AGENTS.md`、合并到 system prompt（静态 prefix 之后）、单文件 40KB 截断、不提供 AI 写指令文件的工具
- **不做**：`.warpcode/rules/*.md` 分文件 glob 条件加载（后续版本考虑）、AI 写指令工具

### v0.11.5 Agent Runtime

- **做**：`src/runtime/` 作为 harness 对外唯一契约、AgentRuntime 类封装 messages 状态 + 事件分发 + 权限流程、TypedEventEmitter 17 个 typed 事件、CLI/TUI/VSCode 入口订阅同一套事件、bootstrap 组合根（创建 provider/workspace/tools/permissions/加载项目指令/预构建 static system prompt）
- **不做**：入口层直接 import 内核（由 `npm run check:boundaries` 强制）

### v0.12 Auto-Memory

- **做**：项目本地 `.warpcode/memory/`（不做全局）、`MEMORY.md` 索引 + `<type>/<slug>.md` 主题文件、四分类（user/feedback/project/reference）、`write_memory` two-phase（prepare 预览 → PermissionGate 强制 confirm → commit 落盘）、`bypassPermissions` 仍强制确认、单主题 2KB / 总量 32KB、priority=200 静态注入、超 30 天漂移警告、`memoryWritten` runtime 事件、`WARPCODE_DISABLE_MEMORY=1` 开关
- **不做**：`read_memory`、智能相关性检索、子代理自动提取、全局/团队记忆、update/delete 工具

### v0.13 Skills

- **做**：`.warpcode/skills/<name>/SKILL.md` 格式（flat frontmatter + 16KB 正文上限）、四个 bundled skills（code-review/test-writer/refactor/bug-fix）、项目技能可同名覆盖、两层渐进披露（启动注入元数据 → 激活注入 priority=300 全文）、`/skill list`/`/skill <name>`/`/skill unload`、模型 `skill` 工具走 PermissionGate、加载/卸载重建 static system prompt、活跃技能不持久化
- **不做**：多文件 Skill Package（v0.20）、独立读取工具（v0.20 复用 read_file）

### v0.14 Hooks

- **做**：八类钩子（beforeModelRound / afterModelRound / beforeToolCall / afterToolCall / afterFileWrite / afterCommand / onError / afterUserTurn）、`.warpcode/hooks.json` 配置、`WARPCODE_DISABLE_HOOKS=1` 禁用、首次加载项目 hooks 需 hook_trust 信任确认、`hookExecuted` runtime 事件、`src/hooks/` 模块（registry / config / executor / types）
- **不做**：hook 内联脚本、hook chain 组合、远程 hook

### v0.15 Read-only Subagent

- **做**：`run_subagent` 工具 + `src/subagent/` 模块、只允许只读工具白名单（read_file/list_files/glob/grep）、独立上下文 + 最大轮数限制、只回传结果摘要、主 agent 可并行启动多个子 agent
- **不做**：可写子 agent、reviewer/planner/verifier 角色（v1.5）、跨 agent 工作流编排（v1.5）

### v0.16 TUI 重新设计

- **做**：基于 Ink 重写（chat/tool call/todo/diff 区域、status line、approve/reject、多行输入、光标定位、消息视觉区分、平滑滚动）
- **不做**：macOS Terminal.app 下中文 IME 修复（应用层无法解决，留给 v0.18 VSCode 扩展）

### v0.16.1 Plan Mode

- **做**：`plan` 作为第五种 PermissionMode、非只读工具在权限检查链最前端被短路拒绝、`enter_plan_mode` / `exit_plan_mode` 工具、exit 提交计划（全文 + 结构化 Todo 步骤）经用户批准后恢复原模式、`/plan` / `/normal` 斜杠命令、`modeChanged` runtime 事件、resume 时恢复进入前模式
- **不做**：Plan Mode UI 在 TUI 里专属设计（v0.18+ 在 VSCode 扩展里统一处理）

### v0.17 开源可用版本

- **做**：`warpcode doctor` 自检命令、preflight 启动检查、首启欢迎 banner、多级 `.env` 加载（cwd 优先 + `~/.warpcode/.env` 兜底）、Windows shell 支持（Git Bash / WSL / 实验性 PowerShell + `WARPCODE_SHELL` 覆盖）、跨平台 CI（GitHub Actions）、完整文档套件（quickstart/configuration/usage/security/faq/troubleshooting）、`warpcode doctor --json`
- **不做**：自动迁移工具（v0.17 起项目由 LoopForge 改名 Warpcode，环境变量 `LOOPFORGE_*` → `WARPCODE_*`，零存量用户不提供迁移）

### v0.18 VSCode 扩展入口

- **做**：`src/entrypoints/vscode/`（extension.ts / webview/provider.ts / webview/runtime-host.ts / components/）、bash-pty.ts（`Pseudoterminal`）、会话历史、外观设置、工具结果一键打开文件、构建产物 `vscode/dist/`、`npm run package:vscode` 打 vsix
- **不做**：diff apply（v1.4）、selection context（v1.4）、diagnostics 内联展示（v1.4）

### v0.19 Turn 生命周期与可中断执行

- **做**：turn 状态机（idle/running/waiting_permission/aborting/error）、TurnController 单 turn 互斥、AbortSignal 全链路穿透（模型流 / ToolExecutor / bash / web_fetch / 子 agent / hook）、并发策略"中断重发"（运行中发送 = 中断当前 turn 后启动新 turn）、runtime 通过 `statusChanged` 成为状态唯一真相源、中断时修复 transcript（未执行工具合成 cancelled result）、turnStarted/turnAborted runtime 事件 + session log 事件
- **不做**：turn 并行（永远单 turn）、自定义 abort 重试策略（固定 [500,1000,2000]ms 退避）

### v0.20 Skill Packages

- **做**：`SKILL.md` 同目录下支持 `references/` / `templates/` / `examples/` / `scripts/`、manifest 启动索引（不含正文）、Dirent + lstat 拒 symlink、单资源 64KB / 整包 256KB / 单技能 50 文件上限、priority=300 段以完整 workspace 相对路径列出 Available resources 清单、附属资源不设独立读取工具（模型按需用 `read_file`）、脚本不自动执行（经 `bash` + PermissionGate）
- **不做**：独立读取工具、独立执行工具、插件系统（v1.3）

### v0.21 配置系统重构

- **做**：`.warpcode/warpcode.jsonc`（JSONC，可提交、无密钥）结构化主配置（providers / model / agents / permissions / features / runtime / webSearch）、`~/.warpcode/auth.json`（0600）独立密钥存储、`.env` 降级为环境覆盖通道、多 provider × 多模型（`provider/model` 引用语法）、内置 provider catalog + 用户 partial patch 合并、手写 schema 严格拒绝未知字段、收拢所有 `WARPCODE_DISABLE_*` 到 `config.features`、保留 PermissionMode 五种 UX、`src/config/` 为内核（入口层不直读 process.env.WARPCODE_*）、`src/runtime/config.ts` facade、`warpcode config init/show/set-key/unset-key` 子命令、VSCode 设置页拆 Credentials tab + Project config tab
- **不做**：迁移工具（旧 `WARPCODE_API_KEY` 无 id / `.warpcode/config.json` 静默失效，零存量用户不提供迁移）、OAuth 运行时行为（类型定义预留 `oauth`，v0.21 只用 `api_key`）、数据库存储密钥

---

## v1.x → v2.0 中长期路线

> **v1.x 已冻结**（v1.2.2 为最后版本）。v1.3 / v1.4 / v1.5 / v1.6 原规划不再推进，后续所有架构演进全面转向 v2.0 经络式 Harness 架构（见 [roadmap-v2.md](roadmap-v2.md)）。下表保留作为历史记录。

排序原则：**先做杠杆最高的（让 agent 能力倍增），再做体验打磨和安全加固**。

| 版本 | 名称 | 状态 | 一句话 |
|---|---|---|---|
| v1.0 | MCP 支持 | ✅ | 接入 Model Context Protocol（Tools + Resources + Roots + Elicitation + OAuth 2.1 PKCE + Deferred Tools/ToolSearch） |
| v1.1 | LSP 集成 | ✅ | 聚合 `lsp` 工具 8 op + push/pull 双诊断 + 24 个 server catalog + multi-server 扇出 |
| v1.1.1 | 配置页统一 | ✅ | VSCode 设置页合并右上角入口为单一 ⚙️ + 七 tab 结构 |
| v1.2.0 | 项目导航 | ✅ | find_file（fzf 打分 + frecency/mtime）+ project_overview + lsp_diagnostics 工具 + workspace 诊断段 |
| v1.2.1 | 体验打磨（搜索个性化） | ✅ | grep rg-hybrid 化 + 排序 + VSCode 活动编辑器上下文 + @-提及补全 |
| v1.2.2 | Reference 跨项目 | ✅ | @\<ref\>/\<path\> 路径语法 + multi-root LSP + 写硬 deny + local + git 引用 |
| v1.3 | Plugin System | 规划 | 社区扩展能力 |
| v1.4 | IDE Integration 深化 | 规划 | 编辑器工作流深化 + LSP 写操作 |
| v1.5 | Advanced Orchestration | 规划 | 复杂 agent 协作 |
| v1.6 | OS-level Shell Sandbox | 规划 | 系统级安全加固 |
| v2.0 | 经络式 Harness 架构 | 规划 | 内核插件化 + web 为主界面，详见 [roadmap-v2.md](roadmap-v2.md) |

### v1.0 MCP 支持 ✅

- **做**：Tools（discovery/call/annotations/progress/list_changed）+ Resources（list/read）+ Roots（workspace 声明）+ Elicitation（form 模式）+ OAuth 2.1 PKCE（远程 server 认证）、stdio + streamable HTTP transport
- **做（关键设计）**：Deferred Tools + 常驻 `tool_search` 元工具（MCP server 默认只暴露名字，模型按需加载完整 schema；`alwaysLoad` 豁免 + token 阈值自适应）
- **做（生态兼容）**：读标准 `.mcp.json` + `warpcode.jsonc` 的 `mcp.servers` 段、项目级 server 首次连接需信任审批（fingerprint 变化重新审批）
- **做（集成）**：MCP 工具投影为 `ToolDefinition` 走现有 ToolExecutor / PermissionGate / AbortSignal，不新增执行路径
- **不做**：自定义 MCP transport、远程 server 缓存池（连接级复用即可）

### v1.1 LSP 集成 ✅

- **做**：单个聚合 `lsp` 工具（不拆 N 个避免注意力稀释）+ 8 个只读 operation（hover / goToDefinition / findReferences / documentSymbol / workspaceSymbol / goToImplementation / incomingCalls / outgoingCalls）、行列参数对模型 1-based 内部转 0-based
- **做（诊断闭环）**：push（监听 `textDocument/publishDiagnostics`）+ pull（主动 `textDocument/diagnostic`，含多 identifier 并行）+ **race-to-unblock**（谁先产出当前文件诊断谁解锁 turn，慢通道后台继续合并，移植 opencode 方案）；`edit_file`/`write_file` 落盘后自动 touchFile，把诊断注入 `<diagnostics>` 块
- **做（基础设施）**：新增 `src/lsp/`（client/manager/catalog/diagnostic/formatter），`vscode-jsonrpc` 薄协议层（不用 vscode-languageclient 绑定 VSCode 宿主）、stdio only
- **做（catalog）**：24 个内置 server（14 个语义/类型 + 10 个 lint/额外语言）、root 标记发现 + 二进制探测与安装引导、多 server 并行扇出、typescript/deno 互斥
- **做（可靠性）**：initialize/请求/诊断超时、崩溃隔离与重启一次、spawn 去重、stderr 消费、进程树清理、AbortSignal 穿透、`window/workDoneProgress/create` 应答与 `$/progress` 消费、`lspServerStatus` runtime 事件
- **做（配置）**：`warpcode.jsonc` 的 `lsp.servers` 段、`features.lsp` 开关（默认开，`WARPCODE_DISABLE_LSP=1` 兜底）
- **不做**：WorkDoneProgress 转发到 VSCode 状态栏 UI、"Show LSP Servers"面板 + 手动重启（v1.1.x 补丁）、长尾 catalog server（csharp/jdtls/kotlin/ocaml/haskell 需要捆绑运行时或自动下载的，留 v1.3 插件）、`workspace/diagnostic` 全项目诊断（v1.2）、`rename` / `codeAction` / `formatting` 等写操作（v1.4）、自动下载/安装 server、completion（对 agent 无用）、incremental text sync、HTTP transport

### v1.1.1 配置页统一 ✅

- **做**：合并右上角 MCP/⚙️ 两个入口为单一 ⚙️、设置页改为左侧 tab 导航 + 右侧内容（通用 / Providers / Credentials / MCP / LSP / 功能 / 配置文件 七个 tab）、补齐外观设置 UI（字体、宽度等）
- **不做**：User/Project 拆分 sub-tab（合并视图）、原生 VSCode settings.json 接管（设置页独立 UI）

### v1.2.0 项目导航 ✅

- **做（第 2 层）**：FileIndex + `find_file`（fzf 打分移植 + frecency + mtime + 两阶段 git 收集 + walkFiles 兜底 + FNV-1a 采样签名 + 渐进构建）
- **做（第 4 层）**：`lsp_diagnostics` 工具（scope:file 主动同步等待 / scope:workspace 聚合快照）+ 全项目诊断 system prompt 段（LRU + 30s 节流 + 500ms 预算）+ ContentModified 重试（-32801 + [500,1000,2000]ms 退避）+ `typeDefinition` op + workspaceSymbol 增强（空 query + kind/filePath 过滤 + limit）
- **做（第 1 层基础版）**：`project_overview` 工具（项目类型 / 主入口 / README 摘要 / 顶层目录 / git 状态 / 规模）
- **做（集成）**：三个 feature flag（projectIndex/projectOverview/lspDiagnostics）热切换，分层架构 v1.1 LSP 已建的不动
- **做（hotfix）**：grep 大文件假阴性修复（>200KB 不再整文件跳过，`fs.createReadStream` + `readline` 流式扫描）
- **不做**：自建持久化符号索引（SQLite/leveldb）、tree-sitter 自建跨语言符号解析、embedding/向量搜索/RAG、chokidar/fs.watch 全量监控、跨语言统一符号库 / 全局 call graph 持久化、LSP `rename`/`codeAction`/`formatting`（v1.4）、LSP catalog 长尾扩量（v1.3）、completion / incremental text sync / HTTP transport、frecency 持久化（重启从零积累，刻意为之）

### v1.2.1 体验打磨（搜索个性化）✅

- **做（grep rg-hybrid）**：新增 `@vscode/ripgrep` 依赖（vsix 经 runtimeDependencies 打包 `dist/bin/rg`，npm 包走 optionalDependencies 平台分流）、三级优先级链 `src/tools/grep-engine.ts`（系统 rg → rg-vscode → v1.2.0 纯 JS StreamEngine 兜底，DI seam `pickGrepEngine(deps)` + 测试用 `setEngineForTests`）、行截断统一收拢到工具层（`formatMatchLine` + `clipMatchLine`，rg 引擎返回完整行）
- **做（排序）**：`src/tools/grep-ranking.ts`（mtime 0.30 / density 0.25 / type 0.15 / frecency 0.30 加权 + 截断提示）
- **做（frecency 扩展）**：read_file/edit_file/write_file 权重 1.0、grep 命中 count×0.15 封顶 1.0（agent-runtime afterToolCall 统一观察点写入）
- **做（VSCode 活动上下文）**：`src/entrypoints/vscode/workspace-activity-state.ts` 纯状态机 + `workspace-activity.ts` VSCode 适配层、runtime 私有 state + `setWorkspaceActivity()` 静默 setter、每轮 `<workspace_activity>` 动态段、CLI/TUI 自然降级、输入框上方"活动编辑器"指示器 + 设置页开关 `showActiveEditorIndicator`
- **做（@-提及补全）**：`@` 触发 + FileIndex 查询经 `find_file_search`/`find_file_results` postMessage 频道、provider.ts 路由转发 host、键盘 ↑↓/Enter/Tab/Esc + 鼠标选择、IME composing 防误触、CJK 边界支持
- **做（overview 增强）**：recentCommits 结构化（shortHash/subject/dateISO）、languageRatios（语言占比，不进 compact 段 fingerprint）
- **不做**：frecency 持久化（v1.2.0 同款决定）、新 feature flag（grep 增强不加开关，排序出问题不影响正确性）

### v1.2.2 Reference 跨项目 ✅

- **做（路径语法）**：`@<ref>/<path>` 路径语法（reference 路径**必填**前缀，不 fallback workspace，参考 opencode 验证）
- **做（解析）**：`references/resolve.ts` 的 `parseScope`（`"workspace"` 缺省 / `"all"` / `"reference:<name>"`）+ `references/walk.ts` 的 `walkReferenceFiles` / `listReferenceFiles` 跨根遍历辅助
- **做（跨根工具）**：`list_files` / `glob` / `grep` 三个工具新增 `scope` 字段（grep 跨根时按根独立跑引擎后合并 RawMatch[] 再统一排序）
- **做（multi-root）**：`Workspace` 接口 `setReferenceRoots?` / `getReferenceRoots?` 可选方法（不破坏）、`FileIndex` 多根（`addPaths` / `removePathsWhere` 增量）、`ProjectIndexService.attachReference` / `detachReference`、`LspManagerOptions.extraRoots`、`LspController.addRoot?` / `removeRoot?`、`LspClient` initialize 传完整 `workspaceFolders` 数组
- **做（生命周期）**：`ReferenceService` 长生命周期（启动物化、5 分钟定时 refresh、单失败不阻塞、失败退避 30s 起步封顶 1h、`~/.warpcode/repos/` 缓存保留）
- **做（权限）**：`PermissionGate.checkReferenceViolation` reference 路径写硬 deny（任何 PermissionMode 包括 bypassPermissions 不能放行，双保险：bash-risk 升级 dangerous + 工具层 prepare 阶段再检查）、bash-risk `classifyBashCommand` 加 `allowedExternalRoots` 第二参数
- **做（可见性）**：`<available_references>` 静态 prompt 段（priority=70）
- **做（VSCode 集成）**：设置页 ReferenceSection 组件（嵌在 FeaturesTab 底部，加/删/刷新/状态徽标）、postMessage 协议 `references_list` / `references_add` / `references_remove` / `references_refresh`、runtime 事件 `referencesChanged` 桥接 ReferenceTab 自动刷新
- **做（配置）**：`features.references`（默认 `false`，实验性）、`WARPCODE_DISABLE_REFERENCES=1` 环境变量兜底
- **不做**：零新增 npm 依赖（git 走 `child_process.spawn`，flock 自实现）、自动下载 LSP 二进制、Reference 写入（任何模式硬 deny）、按需刷新（用户主动 `references_refresh`）

### v1.3 Plugin System

- **做**：本地插件清单与生命周期管理、插件可自定义 tool / skill / hook、插件权限边界
- **做（承接 v1.1）**：插件可向 v1.1 建立的 server catalog **贡献 LSP server 条目**（带扩展名匹配 / root 发现 / spawn 命令 / 初始化选项），让社区语言/小众语言无需改 Warpcode 内核即可获得语义支持；插件声明的 server 与内置 catalog 走同一套 spawn 去重 / 权限 / 超时和沙箱（v1.6）通道
- **不做**：插件市场、远程插件、插件签名（先做本地插件 + 信任审批，远程/市场留后续）

### v1.4 IDE Integration 深化

- **做**：v0.18 已有基础版之上深化——diff apply（直接在编辑器应用 diff）、selection context（把选中代码带入对话）、diagnostics context（结合编辑器诊断信息）
- **做（承接 v1.1 LSP 写操作）**：
  - `rename`：调用 `textDocument/rename` / `prepareRename`，拿 `WorkspaceEdit` 经现有 edit_file 管线（生成 diff preview、过 PermissionGate、支持跨文件修改的原子应用与回滚）
  - `codeAction` / quickfix：`textDocument/codeAction` 修复动作，能产生 `WorkspaceEdit` 的走 edit_file/diff preview/确认链；命令类 action（要求执行命令）暂不执行或交 bash 通道
  - `formatting`：`textDocument/formatting` / `rangeFormatting` 返回的 `TextEdit[]` 经 diff preview 应用，与 hooks 的 afterFileWrite 格式化职责划清边界
- **不做**：completion（对 agent 无用）、incremental text sync、HTTP transport

### v1.5 Advanced Agent Orchestration

- **做**：更多 agent 形态（reviewer / planner / verifier）、跨 agent 工作流编排、可写子 agent（在 v0.15 只读 subagent 基础上扩展）
- **做（承接 v0.15）**：把只读并行 subagent 扩展到完整协作能力
- **不做**：分布式多机 agent（单机本地 agent）、agent 间共享持久内存（留 v0.x memory 演进）

### v1.6 Security Hardening / OS-level Shell Sandbox

- **做**：bash 系统级隔离——Linux/WSL2 用 bubblewrap（bwrap）做命名空间隔离、macOS 用 Seatbelt（sandbox-exec）、Windows 用 Job Object；workspace-only 文件系统视图、默认禁网、临时 HOME、CPU/memory/process 限制、进程树隔离
- **做（承接 v1.1 LSP）**：把 v1.1 起 spawn 的 **LSP server 子进程一并纳入沙箱**——某些 language server（rust-analyzer / gopls / sourcekit 等）会联网查依赖、触发构建、写缓存，需要与 bash 同等的文件系统视图约束和网络限制；catalog 中按 server 声明是否需要网络/文件系统外访问，默认收紧
- **参考 Claude Code 实践**：本地 socket 代理管控沙箱网络
- **不做**：硬件级隔离（VM/eBPF）、跨用户隔离（单用户本地 agent）

### v2.0 Local Coding Agent

- **做**：v0.x + v1.x 所有核心能力的稳定总和——agent loop + 文件读写编辑 + bash + 权限系统 + session resume + context manager + project instructions + auto-memory + skills + hooks + subagent + 多 provider 多模型（v0.21）+ MCP + LSP + 插件系统 + 沙箱加固。第一个真正意义上的产品级主版本
- **不做**：v2.1+ 才考虑的方向（云端 agent、多 agent 协作进化、长期学习、AGI 路线等，留给未来的 roadmap）

---

## 学习顺序（个人实现参考）

按 roadmap 版本顺序即可，**第 2 步 Manual Tool Loop 最重要不要跳过**。

```
1.  Streaming Chat（v0.1）
2.  Manual Tool Loop（v0.2）         ← 最重要
3.  read_file / list_files / glob / grep（v0.3）
4.  edit_file / write_file（v0.4）
5.  Permission Gate（v0.5）
6.  bash（v0.6）
7.  web search / fetch（v0.6.1）
8.  bash safety hardening（v0.6.2）
9.  session persistence（v0.7）
10. context manager（v0.8）
11. todo（v0.9）
12. git workflow（v0.10）
13. project instructions（v0.11）
14. runtime 契约层（v0.11.5）
15. auto-memory（v0.12）
16. skills（v0.13）
17. hooks（v0.14）
18. subagent（v0.15）
19. TUI / Plan Mode（v0.16 / v0.16.1）
20. 开源可用（v0.17）
21. VSCode 扩展（v0.18）
22. Turn 生命周期（v0.19）
23. Skill Packages（v0.20）
24. 配置系统重构（v0.21）
25. MCP（v1.0）
26. LSP 集成（v1.1）
27. Project Index（v1.2.0 → v1.2.2）
28. Plugin System（v1.3）
29. IDE Integration 深化（v1.4）
30. Agent Orchestration（v1.5）
31. OS-level shell sandbox（v1.6）
```

> 第一目标不是"做一个 Claude Code 替代品"，而是**用渐进式方式把 coding agent harness 的核心机制全部亲手实现一遍**。按这个路线推进，哪怕每个模块第一版都很薄，项目也会非常有价值。
