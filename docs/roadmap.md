# LoopForge 产品迭代规划

LoopForge 采用渐近式迭代路线：每一阶段只解决一个核心问题，每一阶段都能运行、验证，并帮助实现者学习一个 agent harness 的关键概念。

本路线图的目标不是尽快堆功能，而是按照 coding agent harness 的认知路径，逐步把一个从零实现的本地编程 Agent 产品搭建出来。

## 总体原则

LoopForge 的迭代遵循以下原则：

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

LoopForge 的核心数据结构设计应遵循 [LoopForge 数据模型设计原则](architecture/data-modeling.md)。

该文档用于指导 LLM message、stream event、tool、permission、workspace、session log、context、UI event 等核心数据结构的分层设计。

LoopForge 的入口交互层设计应遵循 [入口交互层设计原则](architecture/entry-interaction-layer.md)。

该文档用于指导 CLI、TUI、Web、SDK、IDE、飞书、微信等入口如何通过 `InteractionPort` / `UiEvent` 与 harness runtime 解耦。

LoopForge 的命令执行跨平台设计应遵循 [跨平台命令执行设计原则](architecture/shell-execution.md)。

该文档用于指导 `bash` / 命令执行能力如何分阶段处理 macOS / Linux / Windows 的 shell 语法、可执行文件解析、路径格式和编码差异。

## v0.0 项目初始化：确立项目边界

### 目标

建立 LoopForge 的开源项目基础，让项目有清晰定位和最小工程骨架。

### 要做

- README 产品说明
- MIT License
- 技术栈说明
- 项目原则说明
- 初始化 TypeScript / Node.js 项目
- 配置 npm、tsconfig、eslint、prettier、vitest
- 建立基础目录结构

### 学习重点

- 如何定义一个 agent harness 项目的边界
- 如何把“裸写 harness”原则落实到工程结构里
- 开源项目的基础组成

### 验收标准

- 可以运行 `npm install`
- 可以运行 `npm test`
- 可以运行一个最小 CLI 命令
- README 能清楚说明这个项目是什么

## v0.1 Chat Runtime：最小模型通信

### 目标

先不做工具，只实现一个可以和模型进行流式对话的 CLI。

### 要做

- CLI 入口
- 读取用户输入
- 调用模型 API
- streaming 输出
- 保存简单会话日志
- 基础错误处理
- 基础配置读取，例如 API key、model

### 暂不做

- tool use
- 文件操作
- bash
- memory
- skill
- TUI

### 学习重点

- LLM Messages API
- streaming response
- system prompt
- conversation history
- API error handling
- session log 的基本结构

### 验收标准

用户可以运行：

```bash
loopforge
```

然后输入：

```text
你好，介绍一下你自己
```

LoopForge 可以流式输出回答，并把本次对话保存到本地日志。

## v0.2 Manual Tool Loop：手写工具调用循环

### 目标

实现最核心的 agent harness 机制：模型请求工具，harness 执行工具，工具结果回灌给模型，模型继续推理。

### 要做

- 定义 `ToolDefinition`，描述工具名称、说明、输入 schema 和执行函数
- 定义 `ToolResult`，让工具结果保持结构化，而不是直接等于字符串
- 定义 `ToolContext`，为工具执行预留 workspace、session、日志等上下文入口
- 定义 `ToolRegistry`，负责注册和查找工具
- 定义 `ToolExecutor`，负责执行工具并统一处理成功 / 失败结果
- 定义最小 `Workspace` 抽象，绑定当前工作目录作为 workspace root
- 实现 path safety，确保 `read_file` 只能读取 workspace root 内的文件
- 扩展 `LlmMessage` content block，加入 tool call / tool result 表达能力
- 扩展 `LlmStreamEvent`，加入工具调用完成事件
- 手写最小 agent loop
- 使用 callbacks 作为入口交互层解耦的早期形态，避免 `runAgent` 直接绑定 CLI IO
- 解析模型返回的工具调用
- 构造工具结果并回灌给模型
- 支持多轮工具调用
- 支持最大循环次数
- 实现第一个工具：`read_file`

### 暂不做

- 文件编辑
- 权限系统
- bash
- 复杂上下文管理

### 学习重点

- tool schema
- tool use 协议
- manual agent loop
- stop reason
- tool result 回灌
- 工具作为 harness 操作外部世界的边界
- 为什么 `ToolResult` 不应该只是 string
- 为什么要为只读、并发、安全、权限等工具元信息预留位置
- provider adapter 如何隔离不同模型服务的 tool calling 格式差异
- 为什么文件工具必须通过 workspace layer，而不能直接访问 fs
- path traversal / workspace boundary 的基本安全模型
- 为什么 session log 事件和 UI 展示事件不是同一层
- CLI callbacks 如何作为入口交互层解耦的早期形态
- 为什么 SDK tool runner 不适合第一阶段学习

### 验收标准

用户输入：

```text
请阅读 README.md 并总结这个项目
```

模型能够主动调用：

```text
read_file("README.md")
```

然后根据文件内容生成总结。

这是 LoopForge 第一个真正的 agent harness 闭环。

## v0.3 Workspace Read Agent：只读代码理解能力

### 目标

让 LoopForge 可以作为一个只读代码分析 agent 使用。

### 要做

- `read_file`
- `list_files`
- `glob`
- `grep`
- workspace root 管理
- path safety
- 文件大小限制
- 工具结果截断
- 基础项目结构摘要

### 暂不做

- 修改文件
- 执行命令
- 自动修复

### 学习重点

- coding agent 如何理解代码仓库
- 搜索工具为什么比 bash 更可控
- workspace sandbox 的基本边界
- 工具结果过长时如何处理

### 验收标准

用户可以问：

```text
请分析这个项目的目录结构、入口文件和主要模块
```

LoopForge 能通过 `glob` / `grep` / `read_file` 自己探索项目并总结。

## v0.3.1 Provider Creation Cleanup：收敛模型创建入口

### 目标

在不引入多 provider 复杂度的前提下，把 CLI 中直接创建具体模型 adapter 的逻辑收敛到 LLM 层，让 provider 配置真正生效，并为后续多 provider 支持预留清晰扩展点。

### 要做

- 新增轻量 `createLlmProvider` 工厂函数
- 让 `src/cli/main.ts` 不再直接 `new OpenAICompatibleProvider`
- `createLlmProvider` 根据 `LOOPFORGE_PROVIDER` 创建 provider
- 当前仍只支持 `openai-compatible`
- 对暂未实现的 provider 给出明确错误
- 保持 `LlmProvider`、agent loop、tool system 不变

### 暂不做

- 不新增第二个模型 provider
- 不引入 provider registry
- 不引入 dynamic import
- 不拆分复杂 provider-specific config
- 不引入额外模型 SDK

### 学习重点

- 为什么 CLI 入口不应该直接依赖具体模型 adapter
- 工厂函数和完整多 provider 架构的边界
- 如何让配置层读取到的 provider 字段真正参与依赖组装
- 如何避免在单 provider 阶段过度设计

### 验收标准

`src/cli/main.ts` 只调用统一 provider 创建函数；替换 provider 创建方式不需要修改 REPL、agent loop、tool system 或 workspace。

## v0.4 File Edit Agent：最小代码修改能力

### 目标

让 LoopForge 能够修改文件，但必须经过用户确认。

### 要做

- `edit_file`
- `write_file`
- diff preview
- edit 前必须 read
- edit 前检查文件是否变化
- 用户确认后再写入
- 修改后展示结果
- git diff 集成

### 暂不做

- bash 执行
- 自动测试
- 自动提交

### 学习重点

- coding agent 如何安全编辑文件
- 为什么 edit tool 比 bash 写文件更好控制
- diff preview 的产品价值
- 文件并发修改 / staleness check

### 验收标准

用户输入：

```text
把 README.md 里的某句话改得更简洁
```

LoopForge 能：

1. 读取文件
2. 提出修改
3. 展示 diff
4. 请求用户确认
5. 应用修改
6. 总结结果

## v0.5 Permission Harness：权限系统

### 目标

建立 LoopForge 的安全边界，让所有有副作用的操作都经过策略控制。

### 要做

- Permission policy
- 定义 `PermissionDecision`：`allow` / `confirm` / `deny`，并记录 `decisionReason`
- 引入 `PermissionGate`，在 `ToolExecutor` 执行工具前统一做工具调用级权限决策
- 引入最小 two-phase tool API：`prepare → confirm → commit`
- `edit_file` / `write_file` 这类需要 diff preview 的工具，在 `prepare` 阶段生成 preview，由 ToolExecutor 统一确认，用户确认后才 `commit` 副作用
- tool-level permission
- 定义最小 `PermissionMode`，例如 `default` / `dontAsk` / `acceptEdits`
- `acceptEdits` 只跳过文件编辑确认，不跳过 path safety、read-before-write、staleness check
- bash command 初步分类
- 用户确认交互
- 抽象 AskUser / Permission interaction 边界，避免权限确认逻辑写死为 CLI prompt
- 拒绝后把结果反馈给模型
- 配置文件 `.loopforge/config.json`

### 暂不做

- 不实现完整 plan mode；plan mode 涉及任务计划、todo state 和执行阶段切换，留到 v0.9 Plan & Todo
- 不实现 AI 权限分类器 / auto mode
- 不实现复杂多层权限配置合并
- 不实现完整 bash sandbox
- 不实现 MCP permission

### 权限初版策略

```text
read_file / grep / glob       → allow
edit_file / write_file        → confirm
bash                          → confirm by default
危险 bash                     → deny
```

### 学习重点

- agent harness 为什么必须有权限系统
- 如何把模型意图和用户授权分离
- 为什么权限决策应该集中在 PermissionGate，而不是散落在具体工具里
- PermissionMode 和 PermissionPolicy 的区别
- 用户拒绝工具调用后 agent 如何继续
- 安全和产品体验之间的平衡

### 验收标准

当模型尝试写文件或执行命令时，LoopForge 必须询问用户：

```text
Approve edit to src/foo.ts? [y/N]
```

用户拒绝后，模型应该收到拒绝结果，并调整方案。

## v0.6 Bash & Test Runner：命令执行与验证

### 目标

让 LoopForge 能运行测试、lint、构建等命令，从而完成更真实的编程任务。

### 要做

- `bash` tool
- timeout
- stdout / stderr capture
- exit code
- 长输出截断
- command permission
- 支持常见测试命令
- 支持失败后继续修复

### 暂不做

- 完整 shell sandbox
- 自动 git push
- 外部网络操作自动放行

这些能力都和 `bash` 有关，但风险级别高于“本地运行测试 / lint / build”。v0.6 只负责建立
可确认、可超时、可截断输出的本地命令执行闭环；更高风险的能力会拆到后续阶段单独设计：

- 完整 shell sandbox 涉及文件系统、网络、环境变量和进程资源隔离；v0.6.2 先做实用级 Bash Safety Hardening，更完整的 OS-level sandbox 留到后续安全增强阶段。
- 自动 git push 本质是修改远端仓库状态，属于发布 / 协作工作流，规划在 v0.10 Git Workflow 中实现。
- 外部网络操作自动放行会带来信息泄漏和外部副作用风险；受控网络检索规划在 v0.6.1 Web Search & Fetch Tool 中实现。

### 学习重点

- 子进程管理
- 命令超时
- 长输出处理
- 测试失败反馈给模型
- 真实 coding agent 的 verify loop

这里的 verify loop 指的是：agent 修改代码后运行测试、typecheck、lint 或 build 等验证命令；如果失败，就把 stdout / stderr / exit code 回灌给模型，让模型继续定位、修改并再次验证，直到通过或达到停止条件。它不是单个工具，而是“修改 → 验证 → 再修复 → 再验证”的 harness 闭环。

### 验收标准

用户输入：

```text
修复这个测试失败的问题
```

LoopForge 能：

1. 运行测试
2. 读取失败输出
3. 定位代码
4. 修改文件
5. 再次运行测试
6. 输出最终结果

## v0.6.1 Web Search & Fetch Tool：受控网络检索能力

### 目标

让 LoopForge 在用户授权下查询公开网络信息，获取外部文档、错误信息和 API 用法，并把来源、摘要和截断信息结构化回灌给模型。

这一阶段不追求“深度研究 agent”，只提供两个受控网络工具：搜索公开网页，以及抓取用户或搜索结果中的单个网页内容。

### 要做

- `web_search` tool
- `web_fetch` tool
- 网络请求 timeout
- 搜索结果数量限制
- 网页内容长度限制和截断
- tool result metadata 记录 query / url / source count / truncated 等信息
- permission gate 集成
- 展示搜索 query 或 fetch URL 给用户确认
- 搜索 provider 配置，例如 `LOOPFORGE_WEB_SEARCH_PROVIDER` / `LOOPFORGE_WEB_SEARCH_API_KEY`
- 防止模型自动把本地代码、路径、错误日志或疑似 secret 发送到外部搜索服务
- 将外部网页内容视为不可信数据，避免网页中的 prompt injection 影响 harness 行为

### 暂不做

- 不做登录态网页抓取
- 不做 JS 渲染
- 不做大规模爬取
- 不做深度研究 agent
- 不做自动引用报告生成
- 不做网络内容长期缓存
- 不自动放行外部网络操作
- 不允许绕过 robots / 反爬限制

### 初版权限策略

```text
web_search             → confirm
web_fetch              → confirm
疑似包含本地代码 / secret 的 query → deny 或 confirm with warning
```

### 学习重点

- coding agent 何时需要外部信息
- 为什么网络工具也属于权限系统的一部分
- 如何避免把本地敏感信息发送到外部服务
- 如何处理网页内容中的 prompt injection
- 搜索结果和网页内容如何压缩成可控 tool result
- web_search / web_fetch 与 bash 网络命令的边界区别

### 验收标准

用户输入：

```text
查一下 Vitest 最新版本里如何只运行一个测试文件
```

LoopForge 能：

1. 请求用户确认搜索 query
2. 调用 `web_search` 获取候选来源
3. 根据搜索结果选择相关 URL
4. 请求用户确认 fetch URL
5. 调用 `web_fetch` 获取网页内容
6. 基于来源内容回答，并说明结果是否被截断

## v0.6.2 Bash Safety Hardening：命令执行安全增强

### 目标

在 v0.6 已经具备 `bash` tool 的基础上，补强命令执行的安全边界，让 LoopForge 能更稳妥地运行本地测试、构建和诊断命令，同时降低误删文件、泄漏 secret、失控进程和意外联网的风险。

这一阶段不承诺完整 OS-level shell sandbox，而是先实现实用级安全增强。完整 sandbox 涉及文件系统、网络、环境变量、进程资源和跨平台隔离，后续可以作为更大的安全增强阶段继续推进。

### 要做

- 更细的命令风险分类：`read_only` / `test_or_build` / `workspace_write` / `network_or_external` / `dangerous`
- 引入 ShellProvider 抽象，把不同 shell 的差异收敛到统一接口，上层只负责 spawn 和收集输出
- 引入更安全、更跨平台的 `command + args` 执行模式，减少对 shell 字符串解析的依赖
- 跨平台适配：shell 路径探测、Windows 下 `npm` / `npx` 的 `.cmd` 处理、路径转换、常见误用重写（详见 [跨平台命令执行设计原则](architecture/shell-execution.md)）
- 固定命令工作目录为 workspace root
- 环境变量白名单，默认不把完整宿主环境暴露给命令
- 输出中的 secret-like 内容脱敏（secret-like 指“看起来像密钥 / token / 密码”的内容，靠模式启发式识别——例如 `sk-`、`ghp_`、`AKIA` 等前缀，或 `API_KEY=` / `token:` / `password=` 后的长随机串；命中即打码后再回灌模型 / 写日志，避免命令输出意外泄漏敏感信息。因无法 100% 确定真假，故称“-like / 疑似”）
- timeout 后清理子进程 / 进程树
- 明显危险命令默认拒绝，例如 `rm -rf /`、`sudo`、`chmod -R 777`、`dd`、`mkfs`
- 识别常见外部网络命令，例如 `curl`、`wget`、`npm install`、`git push`（识别本身不拦截，目的是把它们归到 `network_or_external` 高风险等级，从而触发下一条更严格的确认 / 在受限模式下拒绝；也用于堵住“模型借 bash 跑 curl 绕过 web_search / web_fetch 偷偷联网”的后门）
- 对 `network_or_external` 和 `dangerous` 风险级别使用更严格的 permission decision
- 在 tool result metadata 中记录 risk level、exit code、timedOut、truncated 等信息

### 暂不做

- 不做完整容器 / VM 隔离
- 不做跨平台系统级 sandbox backend
- 不保证命令无法通过 shell 语法或脚本间接访问 workspace 外部资源
- 不做 package manager postinstall 脚本隔离
- 不自动允许联网命令
- 不自动执行发布、部署或远端写操作

### 学习重点

- 为什么 `bash` tool 的安全边界比文件工具更难
- 命令风险分类和权限模式如何结合
- timeout 之后为什么要清理整个进程树
- 环境变量和命令输出为什么都可能泄漏 secret
- 实用级 hardening 和完整 OS sandbox 的边界

### 验收标准

用户输入：

```text
运行测试并告诉我失败原因
```

LoopForge 能：

1. 将 `npm test` 识别为 `test_or_build`
2. 请求或应用对应权限策略
3. 在 workspace root 下执行命令
4. 捕获 stdout / stderr / exit code
5. 对长输出截断并记录 metadata
6. 如果命令超时，终止相关子进程

当模型尝试执行明显危险命令时，例如：

```bash
rm -rf /
```

LoopForge 应直接拒绝执行，并把拒绝原因回灌给模型。

## v0.7 Session Persistence：会话持久化与恢复

### 目标

让 LoopForge 不只是一次性工具，而是一个可恢复、可调试的 agent runtime。

### 要做

- JSONL transcript（"transcript" 在 v0.7 语境里特指磁盘上的会话实录文件 `.loopforge/sessions/*.jsonl`。用"每行一个 JSON 事件"的格式，把一次会话的完整经过——message / tool_call / tool_result / 生命周期事件——按时间追加。append-friendly、崩溃时已写入的行仍可解析、可流式读取。v0.2 已实现**写入**，v0.7 的重点是补上**读取 / 恢复 / 回放**这一半）
- session id（一次会话的唯一标识，时间戳 + 随机后缀，如 `session-2026-06-22T11-44-17-127Z-snpncu`；用于命名 jsonl 文件和 `resume <session-id>` 定位。v0.2 已实现）
- session metadata（关于会话本身的档案信息：model / provider / 起止时间 / 轮数 / token 用量等，不是会话内容而是描述它的属性；用于“列出历史会话”和快速查询，不必解析整个 transcript。v0.7 新增，需决定放 jsonl 内的 meta 事件还是单独的 .meta.json。注意：**不引入 active/ended 等状态字段**，理由见下方设计决策）
- tool call log
- usage log
- resume session（“读档继续”：读取某个会话的 transcript，把其中能进上下文的 message / tool 结果重建为上下文，让 agent 带着历史**继续对话**。注意——恢复历史这一步只是读文件、在内存里重建上下文，**不调模型**；只有恢复之后你输入的新对话才会调模型、执行新工具。需跳过 session_start 等不该进上下文的生命周期事件，这正是 SessionLogEvent ≠ LlmMessage 的意义。resume 对**所有**会话一视同仁——历史就是历史，不论当初怎么停的）
- replay session（“录像回放”：按时间顺序把已结束会话的事件重新展示一遍，用于调试 / 复盘 / 演示——**只读重现，不调模型、不执行工具**。比 resume 简单，所有事件按序显示即可）
- crash recovery 初版（启动时提示“是否继续上次的会话”，把崩溃恢复和“继续上次会话”统一成一件事——不专门检测崩溃。靠下方的全局指针定位“上次会话”，无需 session_end / 崩溃判定）

### 设计决策：会话生命周期不用“结束标记”，改用全局指针

最初设想用 `session_end` 事件或 metadata 的 `status: active/ended/crashed` 标记会话是否结束，但推敲后放弃，理由：

- **resume 对所有会话一视同仁**：一个会话不论正常 `/exit` 还是崩溃中断，留下的都是一段完整的历史 transcript，resume 的逻辑完全相同。既然如此，“是否正常结束”对能否恢复、如何恢复**没有任何影响**——标记它没有实际意义。
- **“正常结束就不提示恢复”是伪限制**：用户完全可能想接着上次正常结束的会话继续干。
- 因此 `session_end` 事件和 `status` 字段都被移除/弱化。

改用**一个全局根记录**（如 `.loopforge/sessions/index.json`）存 `currentSessionId` 指向最近活跃的会话：

- “当前会话” = 直接读 `currentSessionId`，O(1)，不必扫描或比时间。
- crash recovery = 启动时问“要继续 `currentSessionId` 指向的会话吗？”——自然涵盖正常退出和崩溃两种情况，不需要崩溃判定、不需要 PID 存活 / updatedAt 心跳。

**初版局限（可接受）**：`currentSessionId` 是单指针，同一 workdir 同时开多个会话时（两个终端 / IDE+终端）会互相覆盖，crash recovery 只能自动指向最后启动的那个。但**数据不丢**——每个会话是独立 jsonl 文件，并发各写各的，被“挤掉”的会话仍可用 `resume <id>` 手动恢复。真正的并发支持（把单指针升级为带 pid 的活跃会话列表）留待后续。

### 学习重点

- agent 会话如何持久化
- 为什么 transcript 对调试非常重要
- 如何设计 replayable event log
- session 和 messages 的区别

### 验收标准

用户可以：

```bash
loopforge resume <session-id>
```

继续上一次任务。

## v0.8 Context Manager：上下文管理

### 目标

解决 messages 无限增长的问题，让较长任务可以持续运行。

### 要做

#### token estimate

**是什么**：在每次调用模型前，估算当前 `messages[]` 总共消耗了多少 token。

**为什么重要**：
- 没有这个测量，就不知道上下文离上限还有多远
- 不知道什么时候该裁剪、裁剪多少
- 是整个 Context Manager 的前提和基础

**实现方式（从简到精）**：
1. 字符数粗略估算：`总字符数 / 4`（英文）或 `/ 1.3`（中文），v0.8 初期先用这个
2. tiktoken 精确计数：用 OpenAI 的分词库做真实分词
3. 模型专属分词器：最精确但最慢

**代码形态**：
```typescript
function estimateTokens(messages: LlmMessage[]): number;
```

---

#### message trimming

**是什么**：当 token 数接近上限时，删除早期的消息，给新内容腾出空间。

**裁剪策略**：
- System Prompt 永远保留
- 保留最近的 N 轮对话（如最近 10 轮）
- 删除更早的历史消息

**注意**：简单删除会丢失上下文，只适用于短期任务。

---

#### tool result compression

**是什么**：对大的工具输出做压缩或截断，而不是完整回灌。

**常见场景**：
- `grep` 返回了 500 行匹配结果
- `bash` 命令输出了几 KB 的日志
- `read_file` 读了一个大文件

**压缩方式**：
- 截断前 N 行，提示"还有更多"
- 去掉重复行和空行
- 提取关键信息（如错误信息、最后 N 行）

---

#### summary message

**是什么**：用模型把早期历史对话总结成一条摘要消息，替代原来的多条消息。

**工作方式**：
```
早期 50 条消息 → 模型总结 → 1 条 "这是之前对话的摘要..."
```

**风险**：
- 有损压缩，可能丢失关键细节
- 摘要本身也消耗 token
- 连续多次摘要会造成信息漂移

---

#### 保留当前任务状态

**是什么**：有些信息绝对不能丢，无论上下文怎么压缩，甚至跨越会话恢复时都要完整保留。

**两个层面的含义**：

1. **同一会话内（v0.8 Context Manager）**：
   - 做 message trimming / summary 时，任务状态不参与压缩
   - 永远完整地放在 messages 的最前面

2. **跨越会话（和 v0.7 Session Persistence 联动）**：
   - `session resume` 恢复会话时，任务状态也要恢复
   - 不能只恢复 messages，而丢失了任务进度

**必须保留的内容**：
- 用户的原始需求和目标
- 当前执行到哪一步
- 已完成的子任务清单
- 遇到的阻塞问题
- 已经确认过的决策

**实现方式**：
- 任务状态单独结构化存储（不是纯文本）
- 每次模型调用前，重新注入到 messages 最前面
- 持久化时，和 session metadata 一起存

---

#### 保留最近 N 轮

**是什么**：裁剪策略的硬规则，最近的 N 轮完整保留。

**原因**：
- 最近的对话相关性最高
- 正在进行的推理链不能断
- 刚执行的工具调用结果需要完整上下文

**典型值**：最近 10 ~ 20 轮。

---

#### 保留 todo / plan

**是什么**：任务清单和执行计划是高价值信息，上下文压缩时永远不丢弃、不摘要。

---

**和 v0.9 Plan & Todo 的区别（关键！）**

| 维度 | v0.8 "保留 todo / plan" | v0.9 "Plan & Todo" |
|------|------------------------|---------------------|
| **成熟度** | 防御性保存 → "别弄丢了" | 主动管理 → "能用、能改、能展示" |
| **存储形式** | 纯文本，混在 messages 里 | 结构化数据，单独存储 |
| **模型能否修改** | ❌ 不能，模型只能在文本里提 | ✅ 可以，通过 `update_todo` 工具 |
| **用户能否看到** | ❌ 看不到，只存在于上下文 | ✅ 能，终端显示 todo 列表 |
| **harness 能否理解** | ❌ 不能，就是一段文本 | ✅ 能，有数据结构可以统计 |
| **能否跨会话** | ⚠️ 隐含在消息历史里 | ✅ 显式恢复 |

---

**递进关系**：

```
v0.8 原本设想：
  todo/plan 存在于 messages 里 → 上下文压缩时识别出来 → 不丢

  ⚠️ 实际状态：这一步在 v0.8 没有实现。
  Context Manager 目前对所有消息一视同仁，不特殊识别 todo/plan。
  如果 todo 在早期消息里，会随其他历史一起被裁掉。

  为什么放弃：
  - 关键词识别不可靠（"TODO" 可能只是讨论中的词汇，容易误判）
  - 让模型用特殊格式标注不稳定（依赖模型主动配合）
  - 真正稳定的保护需要"结构化存储 + 每次注入"，那就是 v0.9 的做法
  - 与其做一个不可靠的中间版本，不如直接在 v0.9 一步到位

v0.9 目标：
  harness 引入结构化 todo → 独立于 messages 存储 → Context Manager
  每次注入 → 天然不会丢；模型能用工具修改；UI 展示给用户
```

**和"任务状态"的区别**：
- 任务状态：偏事实性（"我已经做了 X"）
- Todo / Plan：偏指导性（"接下来我要做 Y"）

---

#### 上下文超限前触发压缩

**是什么**：设置阈值，在真正超限之前就触发压缩动作。

**典型阈值策略**：
- < 70%：安全区，不处理
- 70% ~ 85%：警戒区，裁剪更早的历史
- > 85%：危险区，生成 summary，压缩所有早期消息

**为什么提前触发**：
- 压缩本身也需要时间
- 给本轮模型输出留出足够空间
- 避免刚好卡在线上导致下一轮必爆

### 暂不做

- 复杂向量检索
- 高级自动 compaction
- 多层 memory

### 学习重点

- agent context 为什么会爆
- 工具结果如何污染上下文
- summary 的风险
- 哪些信息应该保留，哪些应该丢弃

### 验收标准

在一个较长任务中，LoopForge 能自动压缩旧上下文，并继续完成任务。

### 当前实现状态（v0.8 完成后）

roadmap 里"要做"章节列了 8 项，但 **v0.8 实际交付的是核心子集**——重型能力（summary）留给 v0.9+。

| 功能 | 状态 | 说明 |
|------|------|------|
| **token estimate** | ✅ 已完成并接入 | 字符数 / 3 × 1.15 安全系数 |
| **message trimming** | ✅ 已完成并接入 | 按 API round 分组裁剪 |
| **tool result compression** | ⚠️ 代码已实现，未接入主循环 | 工具层已有硬截断，累积膨胀场景暂不明显 |
| **summary message** | ❌ 未实现 | 需要额外调 LLM + boundary marker 机制，属于 v0.9+ |
| **保留当前任务状态** | ⚠️ 部分（保留最近 N 轮） | 结构化任务状态识别留到 v0.9 Plan & Todo |
| **保留最近 N 轮** | ✅ 已完成 | 按 API round 分组，最近 10 组完整保留 |
| **保留 todo / plan** | ❌ 未实现 | 依赖 v0.9 的结构化 todo |
| **上下文超限前触发压缩** | ⚠️ 只做了 trim 的触发 | Summary 触发的危险区未实现 |

**v0.8 实际能力**：
- 长任务不会因 context overflow 崩溃（trim 兜底）
- 裁剪后仍超限时会打警告（不主动 summary，但让用户知道）
- 保留 System Prompt + 最近 10 个 API round 完整推理链

**v0.8 未做的部分**：
- Summary 生成（下一阶段的重点）
- 工具结果的自动压缩接入（等真实需求出现时接入）
- Todo / Plan 保护（依赖 v0.9）

## v0.9 Plan & Todo：任务状态管理

### 术语澄清（重要）

Claude Code 里有两种截然不同的概念都涉及"Plan"，容易混淆：

| 概念 | Claude Code 里叫什么 | 本质 |
|------|-----------------------|------|
| **结构化任务清单** | TodoWrite 工具 | 数据结构 + 工具，模型主动用它追踪进度 |
| **只读规划模式** | Plan Mode（Shift+Tab 切换）| 一种运行模式，工具集变只读，先审阅方案再动手 |

**v0.9 只做前者（结构化 Todo）。**

- ✅ v0.9 做：结构化 todo state / update_todo 工具 / 终端展示 / context 注入
- ❌ v0.9 不做：Plan Mode（用户主动切换的只读模式）

**为什么不一起做**：Plan Mode 涉及"工具集运行时切换"、"模式 UI"、"用户命令交互"，改动量约等于再做一个 v0.9，违反"先做透一个"的原则。Plan Mode 放到 v0.14（详见下文）。

**为什么章节名保留 "Plan & Todo"**：v0.7、v0.8 已经在多处引用了"依赖 v0.9 的结构化 todo"，改名成本大于收益。术语澄清在这里说清就好，名字不动。

### 目标

让 LoopForge 在长任务中显式维护计划和进度。

**产品价值**：这是 [philosophy.md](philosophy.md) "目标准确性"里的
**目标记忆 + 进度追踪**两个子问题的实现。偏移检测和目标调整由后续阶段承担。

### 要做

#### todo state

**是什么**：任务清单的**结构化数据模型**——不是 messages 里的一段文本，是一个独立的、有结构的状态对象。

**数据结构示意**：
```typescript
type TodoItem = {
  content: string;         // 描述（"分析项目结构"）
  status: "pending" | "in_progress" | "completed";
  activeForm: string;      // 进行时描述（"正在分析项目结构"，用于展示）
};

// TodoState 就是 TodoItem[]（完全覆盖式更新，不需要额外的 id / createdAt 等元数据）
type TodoState = TodoItem[];
```

**为什么 TodoItem 没有 id 字段**：
- `update_todo` 工具是"完全覆盖"语义（详见下文），不需要 id 定位
- 模型每次传完整列表，harness 直接替换旧的
- 参考 Claude Code 的实际实现——他们的 `TodoItem` 也是只有 content / status / activeForm 三个字段

**为什么要结构化**：
- 文本形态的 todo（"我要先做 A 再做 B"）harness 无法理解、无法展示、无法持久化
- 结构化后，todo 变成"数据"，harness 能读、能改、能展示
- 也是 v0.8 放弃"保护 todo 消息"的最终解决方案——todo 不在 messages 里，天然不会被裁剪

**存储机制：内存 + 从 messages 提取（复用 v0.7 现有基础设施）**

Todo state 采用两层配合，都复用 v0.7 已有的机制：

| 层 | 存什么 | 用途 | 读写频率 |
|---|-------|-----|---------|
| **内存**（RunningSession.todos）| 当前 todo state | Context 注入（每次调用 LLM 前读）| 高频读、每次 tool 调用后写 |
| **messages**（session log 里的 message 事件）| `update_todo` 工具调用本身 | Resume 时从 messages 提取 | Update 时天然追加（tool_call 会被记录）|

**关键洞察**：`update_todo` 是一个工具，它的 tool_call 会被 v0.7 现有的 `SessionLogEvent` 自动记录（`type: "tool_call"`）。**不需要新增 session log 事件类型**——todo 变化天然被 tool_call 记录下来。

**具体做法**：
- **内存**：在 `RunningSession` 上加一个 `todos: TodoItem[]` 字段
- **Update 时**：`update_todo` 工具执行后，同时更新 `runningSession.todos`（内存）——tool_call 由 v0.7 现有的 `recordToolCall` 天然写入 session log
- **Resume 时**：新增一个 `extractTodosFromMessages(messages)` 函数——从后往前扫 messages 数组，找最后一次 `update_todo` 的 tool_call，提取 `input.items` 作为初始 todo state

**函数原型**（v0.9 要实现的核心逻辑）：
```typescript
function extractTodosFromMessages(messages: LlmMessage[]): TodoItem[] {
  // 从后往前扫，找最后一次 update_todo 的 tool_call
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    const toolCall = msg.content.find(
      (block): block is LlmToolCallContent =>
        block.type === "tool_call" && block.name === "update_todo",
    );
    if (!toolCall) continue;
    // 校验 input.items 并返回
    const items = (toolCall.input as any)?.items;
    return Array.isArray(items) ? items : [];
  }
  return [];
}
```

**为什么这样设计**：
- 复用 v0.7 已有的 tool_call 记录机制，不新增事件类型
- 符合 [philosophy.md](philosophy.md) "不为了'未来可能用到'而提前抽象"的原则
- 未来如果真的需要"高效审计 todo 变化历史"，再加专门的事件类型也来得及（Rule of Three）

**会话作用域（重要）**：

Todo state 是**会话内的**，不跨会话：

- ✅ 同一会话中断后 `session resume`，todo 完整恢复（从 messages 提取）
- ❌ 会话 A 的 todo 不会出现在会话 B 里（新会话的 messages 是空的，提取不到）
- ❌ 用户偏好、跨项目知识这类跨会话数据不通过 todo 承载

**为什么 todo 是会话内的**：

Todo 承载的是"当前任务的执行状态"，任务的生命周期就是会话的生命周期。跨会话的知识积累（如"这个用户喜欢 TypeScript"、"这个项目用 JWT 认证"）是另一个概念——由 **v0.11 Memory** 承担，两者语义分工清晰。

**和 Claude Code 的做法一致**：

Claude Code 的实现也是**从 messages 里提取 todo**（他们叫 `extractTodosFromTranscript`，我们叫 `extractTodosFromMessages`——本质是一样的），不引入专门的持久化路径。参考 `temp/claude/src/utils/sessionRestore.ts:77-93`。这个设计：

- 复用现有的 tool_call 记录机制，不引入额外的持久化路径
- 天然支持"会话内"的语义——AppState.todos 每次启动都是空的，只有 `--resume` 时才恢复
- 简洁、优雅、经过了成熟项目的验证

LoopForge v0.9 采用同样的方案。

---

#### todo display

**是什么**：在 CLI 终端里把 todo state 展示给用户看。

**展示效果**（对应"验收标准"里的样子）：
```
Todo:
- [x] 分析项目结构      ← completed
- [🔄] 定位问题文件    ← in_progress
- [ ] 修改代码          ← pending
- [ ] 运行测试
```

**关键点**：
- 每次 todo state 变化时自动更新展示（不是模型输出文本，是 harness 主动渲染）
- 让用户随时知道 agent 在哪一步
- 消除"agent 是黑盒"的感觉

---

#### `update_todo` tool

**是什么**：给模型的一个工具，让它能修改 todo state。

**工具接口**：
```typescript
{
  name: "update_todo",
  description: "Update the current todo list.",
  input: {
    items: TodoItem[]  // 完整替换当前 todo 列表
  }
}
```

**关键设计：完全覆盖语义（不是增量修改）**

`update_todo` 的语义是"**用传入的 items 完全替换当前 todo 列表**"，不是"修改其中某几项"。

- 想改一项 → 传入完整列表，只改那一项
- 想新增一项 → 传入完整列表 + 新的一项
- 想删一项 → 传入完整列表，不包含那一项
- 想重排序 → 传入完整列表，按新顺序

**为什么不做 CRUD 四件套（create / update / delete / list）**：

| 维度 | CRUD 风格 | 完全覆盖风格（选中） |
|------|-----------|-------------------|
| **工具数量** | 4 个 | 1 个 |
| **模型心智** | 要记 id、追踪状态 | 只想"新列表长啥样" |
| **一次意图的调用次数** | 可能 N 次 | 永远 1 次 |
| **状态一致性** | 中途失败可能不一致 | 原子替换，天然一致 |

**核心原则**：**面向 LLM 的工具应该幂等、粗粒度、无状态**。CRUD 风格违反了后两条。

**TodoItem 不需要 id 字段**：完全覆盖式更新意味着不需要"定位某一项"来修改，模型直接传新列表就够了。Harness 存储的 TodoItem 也没有 id——这符合 Claude Code 官方 `TodoWriteTool` 的设计。模型只关心 content / status / activeForm，harness 只关心"用新列表替换旧列表"。

**参考实现**：这个设计与 Claude Code 官方 `TodoWrite` 工具一致——一个工具，完全覆盖语义。

**关键点**：
- 模型不能"直接改内存"，只能通过工具调用来改
- 每次 update 都写入 session log，可审计、可 replay
- 让模型从"用文本描述计划" → "用工具管理计划"，是一个语义升级

**何时创建 todo：由模型自主判断，不是用户开关**

Todo 的创建、更新、清空**全部由模型自己决定**，用户不需要显式开启或指定。
这是通过工具的 `description` / `prompt` 教育模型"什么时候该用 todo"实现的——
和 Claude Code 的做法一致（参考 `temp/claude/src/tools/TodoWriteTool/prompt.ts`）。

**判断规则示意**（在工具的 prompt 里教给模型）：

| 场景 | 该用 todo 吗 |
|------|-------------|
| 复杂多步任务（3 步或以上） | ✅ |
| 用户提供多个任务（列表 / 逗号分隔）| ✅ |
| 用户明确要求"列个 todo" | ✅ |
| 非平凡任务需要先规划 | ✅ |
| 单一简单任务（改一个错别字）| ❌ |
| 纯聊天 / 查询 / 概念解释 | ❌ |
| 3 步以内的琐碎任务 | ❌ |

**为什么选择"模型自主"而不是"用户开关"**：

- ✅ **符合 agent 产品定位**：用户不用理解 todo 的存在，就能享受进度追踪的价值
- ✅ **符合 [philosophy.md](philosophy.md) 的"目标准确性"**：让 agent 自己保证不偏移，而不是让用户手动配置
- ✅ **依赖 prompt 工程比依赖用户操作更可靠**：用户不知道"什么时候该开 todo"，但精心设计的 prompt 能让模型学会

**但保留一个兜底开关**：

```env
# .env（可选）
LOOPFORGE_DISABLE_TODO=1  # 强制不注册 update_todo 工具
```

- **默认关闭**——用户不设置，todo 自动可用
- **特殊场景可用**——如做 benchmark 测试时想排除 todo 的干扰
- **99% 场景下用不到**——所以默认行为就是"模型自主"

---

#### 当前任务状态注入 context

**是什么**：每次调用 LLM 前，把当前的 todo state **转成文本注入 messages**，让模型看到"我们在做什么、做到哪里了"。

**采用方案：独立 system 消息注入（放在最新 user 之前）**

```
[system]     ← 原始 System Prompt，稳定不变
[user] "帮我实现登录"
[assistant] ...
[user] ...tool_result...
[assistant] ...
...历史...
[system]     ← v0.9 新增：紧邻最新 user 之前动态注入
             【当前 Todos】
             1. [x] 分析现有 auth 代码
             2. [🔄] 设计新的登录流程 ← 正在做
             3. [ ] 修改 login.tsx
[user] "继续"
```

**为什么这样做**：
- todo state 独立存储，但模型看不到独立存储——只能看到 messages
- 每次注入 = 每次都提醒模型"你的计划是什么、进度到哪"
- 长任务里模型不会"迷失"——它总能看到全局

**为什么用"独立 system 消息"而不是别的方式**：

考虑过三种方案：

| 方案 | 优点 | 缺点 |
|------|------|------|
| **A. 塞进原始 System Prompt 末尾** | 实现最简单 | System Prompt 每次都变 → 破坏 provider 的 prompt caching |
| **B. 独立 assistant 消息（人造）** | Caching 友好 | 是"假消息"，写进 session log 语义不清 |
| **C. 独立 system 消息（选中）** | Caching 友好 + 语义清晰 + 靠近最新 user 消息注意力高 | 需要 provider adapter 处理多 system（Anthropic 原生 API 不允许） |

**关于多个 system 消息的处理**：

- **OpenAI-compatible provider**：直接允许 `messages` 数组里有多个 system 消息，按顺序传给模型。模型会把两条 system 都当作"高权威指令"，位置更新的（第二条 Current Todos）通常注意力更高。
- **Anthropic 原生 provider**（未来支持时）：由 provider adapter 负责合并——把原始 System Prompt 和 Current Todos 拼成一个字符串，传给 Anthropic API 的顶层 `system` 字段。主循环感知不到差异。
- **两条 system 内容分工**：System 1 定义"我是谁、我该怎么做事"（agent 人格 + 规则）；System 2 告诉"当前的进度状态"（动态信息）。不冲突，是互补的。

**和 v0.8 Context Manager 的关系**：
- v0.8 只做了"消息裁剪"，todo 如果在 messages 里可能会丢
- v0.9 的注入是**主动补充**，即使早期消息被裁，todo state 也每次重新注入
- 这才是"structured memory > 文本摘要"哲学的第一个具体实现

**关于 Prompt Caching 影响（成本考量）**：

现代 LLM provider（Anthropic / OpenAI / DeepSeek 等）都支持 Prompt Caching：
命中缓存的 tokens 按 10% 计费（比全价便宜 90%）。缓存匹配规则是**从头前缀匹配**——
遇到第一个变化的位置就停止匹配，之后的全部按全价重算。

三种方案的 caching 效果对比：

| 方案 | 每次不命中缓存的 tokens |
|------|------------------------|
| **A. 塞 System Prompt 末尾** | 全部（System 变 → 后续所有历史失效）|
| **B. 独立 assistant 消息（最新前）** | 只有最后的动态消息 |
| **C. 独立 system 消息（最新前）** | 只有最后的动态消息 |

**具体成本估算**（10 轮对话 / 累计 50K tokens 历史 / Claude 3.5 Sonnet）：

| 方案 | 10 轮总输入成本 | 相对方案 A 节省 |
|------|-----------------|-----------------|
| A | ~$1.50 | - |
| C | ~$0.37 | **省 75%** |

**结论**：方案 C 大幅缓解 caching 问题，但没有完全消除——
- 原始 System Prompt 保持稳定：System 部分永久命中 ✅
- 历史 messages 保持稳定：历史部分命中 ✅
- 最后的动态 system(todo) + user：不命中 ❌（这是不可避免的代价）

**Context Manager 触发裁剪时的例外**：一旦裁剪发生，messages 数组结构改变，从裁剪
位置开始 caching 失效。这不是 v0.9 的问题，是 v0.8 Context Manager 和 caching 之间
的天然矛盾——任何裁剪都会让 caching 失效一次。缓解方式：接受一次损失，之后 caching
会重新建立。

**Todo 全部完成时的行为：清空 + 停止注入**

Todo 的核心价值是"追踪未完成的进度"——一旦全部完成，todo 就完成了它的使命，
不应该继续留在 context 里污染后续对话。

**具体规则**：

| 状态 | 行为 |
|------|------|
| **有未完成的 todo**（至少一项 status ≠ completed）| ✅ 注入到 context |
| **全部 todo 完成**（allDone）| ❌ 不注入，且**自动清空** |
| **没有 todo**（空列表）| ❌ 不注入 |

**为什么全部完成后要"清空"而不是"保留但不注入"**：

- 清空后内存干净，语义明确
- session log 里最新的 tool_call 就是"清空"的行为，Resume 时提取到空列表，一致
- 避免下次误注入"5 个已完成任务"这种噪音信息

**参考 Claude Code 的做法**（`temp/claude/src/tools/TodoWriteTool/TodoWriteTool.ts:69-70`）：

```typescript
const allDone = todos.every(_ => _.status === 'completed');
const newTodos = allDone ? [] : todos;   // 全完成时清空
```

**和"最终总结引用 todo 完成情况"（v0.9 第 5 项）的关系**：

清空是在**总结之后**发生的。`update_todo` 工具收到 "全部 completed" 的 items 时：

1. **先生成总结**：工具返回值里包含"5/5 completed: ..."的完成情况
2. **模型看到 tool_result**，写出用户可见的最终总结（引用 todo 完成情况）
3. **然后清空 runningSession.todos**
4. **下一次 API round**：todo 已空，不再注入

**新任务开始时会重新创建**：

如果用户在"全部完成"之后又提新需求（如"再帮我加一个功能"），agent 会自然地
再次调用 `update_todo` 创建新的 todo 列表——todo 是"当前任务"的追踪，不是
"整个会话"的追踪。

---

#### 最终总结引用 todo 完成情况

**是什么**：任务结束时，agent 的最终总结能引用 todo 的完成情况。

**效果示意**：
```
Agent：任务完成！
       - [x] 分析现有 auth 代码
       - [x] 设计新的登录流程
       - [x] 修改 login.tsx
       - [x] 添加 JWT 处理
       - [x] 写测试

       所有 5 项都完成，登录功能已经实现。
```

**为什么这重要**：
- 让"任务是否完成"变成可验证的事实（对着 todo 检查）
- 用户能直接判断"agent 说完成了" ≠ "agent 真的完成了"
- 未完成的 todo 会明确暴露出来，避免"假完成"

### 学习重点

- 为什么 coding agent 需要 plan / todo
- 状态如何从模型文本中结构化出来
- 长任务中如何减少迷失

### 验收标准

执行一个多步骤任务时，LoopForge 能显示：

```text
Todo:
- [x] 分析项目结构
- [x] 定位问题文件
- [ ] 修改代码
- [ ] 运行测试
```

## v0.10 Git Workflow：提交与推送工作流

### 为什么要做这个阶段

v0.1-v0.9 解决的是"agent 能不能在本地完成代码任务"：读文件、改文件、跑命令、追踪进度。但一个真实可用的编程 agent，终点不是"代码改完了"——**代码改完之后要提交、要推送，用户才能真正用上**。如果每次改完代码都要用户手动 git add/commit/push，agent 的价值就大打折扣。

但 git 操作是高风险区域：
- 模型可以用 bash 执行任意 git 命令，但它不知道哪些危险（`push --force`、推到 main、`reset --hard`）
- 普通 bash 的风险分类器只能识别"是否联网/是否写文件"，识别不了 git 特有的风险等级
- 用户需要在 commit 前看到 diff 摘要、push 前看到会推哪些 commit，而不是被模型一条 `git push -f` 直接搞崩远端仓库
- 模型经常写错 commit message、漏 add 文件、推错分支，需要 harness 把流程框定住

所以 v0.10 不是"给 agent 加几个 git 命令"，而是**在 bash 之上加一层 git 专项护栏**，让 agent 能安全地走完"改完→提交→推送"这最后一公里。

这也是 philosophy.md 里"安全可控"核心价值的落地——v0.5 做了 bash 的通用权限分级，v0.6.2 做了 bash-risk 分类，v0.10 是把同一套机制延伸到 git 这个最高频的真实工作流。

### 目标

让 LoopForge 在用户明确授权下完成本地变更整理、提交、推送 feature branch，形成从"本地修复验证"到"远端推送"的受控工作流。

这一阶段实现的不是默认自动 `git push`，而是可审计、可确认的 Git 发布流程。任何影响远端仓库的动作都必须展示目标 remote、branch、commit 列表和风险说明，并经过用户确认。

### 实现原则（v0.10 新增）

**不做独立 git 工具，全部 git 操作通过 bash 执行。** 参考 Claude Code 的实践：
- 工具数量不膨胀（避免分散模型注意力，保持工具总数在 10 个左右）
- 在 `bash-risk.ts` 分类器里增加 git 子命令的风险分级
- 在 bash 工具的 prompt 里加入正确的 git 操作流程指引
- PR 功能可选，依赖外部 CLI（`gh`），不集成 GitHub API

为什么不加独立 git 工具：
- git commit/push/diff 本质是 shell 命令，bash 已经能执行
- 独立工具会让 tool schema 膨胀（git_add/git_commit/git_push/git_diff/...至少 6+ 新工具）
- 风险控制的关键在"分级确认"而不是"独立工具"——bash 风险分类器已经有这个能力

### 要做

**核心能力（无外部依赖，开箱即用）：**
- 增强 bash-risk 分类器，识别 git 子命令的风险等级
- 在 bash prompt 里加入 git 操作指引（commit 流程、禁止事项、commit message 规范）
- commit 前执行 `git status`/`git diff --stat`/`git diff --cached` 展示完整变更摘要
- 用户确认后通过 bash 执行 `git add` / `git commit`
- push 前展示 remote、branch、将要推送的 commits 列表
- 检测并拒绝 push 到 main/release、force push 等高危操作
- git 操作过程中输出结构化的 CLI 提示（commit 创建成功、push 成功等）
- git 操作写入 session log，便于审计

**可选能力（依赖 `gh` CLI，检测到才启用）：**
- 启动时检测 `gh --version` 和 `gh auth status` 判断是否可用
- 检测到 gh 时，在 bash prompt 里告知模型可以用 `gh pr create`
- `gh pr create` 走 confirm 级权限（需要用户确认标题和正文）
- 没检测到 gh 时，push 完成后提示用户"PR 创建依赖 gh CLI，请手动安装后再创建，或手动在平台创建"
- `gh pr merge` 默认拒绝（和 force push 同级）

### 暂不做

- 不做独立的 git_xxx 工具（git_add/git_commit/git_push/...）
- 不做任务结束后的默认自动 push
- 不自动 push 到 main
- 不自动 force push
- 不自动 merge PR
- 不自动发布 release
- 不自动部署生产环境
- 不集成 GitHub/GitLab/Gitea API（只通过 git/gh 命令）
- 不做 PR review / CI 状态查看（后续版本再考虑）
- 不做 worktree 管理（v0.14 Subagent 阶段再考虑）

### 初版权限策略（整合进 bash-risk 分类器）

```text
git status / git diff / git log / git branch / git remote -v  → allow
git add / git commit                                        → confirm（展示 diff 摘要）
git push 到非 main/release 的 feature 分支                   → confirm（展示 commits 列表）
git push 到 main / master / release / develop               → deny 或 high-risk confirm
git push --force / --force-with-lease                       → deny by default
git reset --hard / git clean -fd / git checkout -- .        → high-risk confirm
git config --global                                         → deny（避免修改用户 git 配置）
gh pr create / gh pr update（gh 存在时）                    → confirm
gh pr merge                                                 → deny by default
```

### 学习重点

- 为什么 `git push` 虽然是 bash 命令，但本质是远端发布操作（本地命令 vs 外部状态变更）
- 如何在通用 bash 工具上叠加专项安全规则，而不是为每种操作新建工具
- 如何在不膨胀 tool schema 的前提下给模型提供正确的操作流程引导
- 如何通过能力检测（`gh` 是否存在）做渐进式功能启用
- 如何把 diff、commit、push 组织成可审计的确认工作流
- 如何降低 agent 把错误代码、敏感信息或 wip 提交推到远端的风险

### 验收标准

**场景 A：本地 commit + push（无 gh）**

用户输入："修完这个问题后帮我提交"

LoopForge 能：
1. 修改代码并运行测试
2. 执行 `git status` / `git diff --stat` 展示变更摘要
3. 请求用户确认 commit message 和将要提交的文件
4. 通过 bash 执行 `git add` / `git commit`
5. 如果当前不在 feature 分支，提示用户或建议创建
6. 展示 push 目标 remote/branch/commits
7. 请求用户确认 push
8. 通过 bash 执行 `git push`
9. 没有 gh 时，提示用户"如需创建 PR，请安装 GitHub CLI：https://cli.github.com/"

**场景 B：commit + push + 创建 PR（有 gh 时）**

用户输入："修完这个问题后，帮我提交到 feature 分支并创建 PR"

LoopForge 能：
1-7 步同上
8. push 到 feature branch
9. 生成 PR 标题和正文，请求用户确认
10. 通过 bash 执行 `gh pr create`
11. 输出 PR URL

## v0.11 Memory：本地长期记忆

### 目标

让 LoopForge 可以跨 session 保存长期有用的信息。

### 要做

- `.loopforge/memory/`
- `read_memory`
- `write_memory`
- `append_memory`
- memory safety rule
- 用户确认写入 memory
- 项目级 memory
- 用户偏好 memory

### 学习重点

- session context 和 long-term memory 的区别
- memory 中不应该保存什么
- agent 如何决定何时读写 memory
- memory 作为文件系统的简单实现

### 验收标准

用户告诉 LoopForge：

```text
以后这个项目默认使用 npm，不要用 pnpm。
```

LoopForge 可以记录到 memory，并在后续 session 中使用。

## v0.12 Skills：任务技能机制

### 目标

让 LoopForge 支持按任务加载专门指导文档。

### 要做

- `skills/<name>/SKILL.md`
- skill metadata
- `/skill <name>` 命令
- skill 内容注入上下文
- 初始内置 skills：
  - code-review
  - test-writer
  - refactor
  - bug-fix

### 学习重点

- skill 和 system prompt 的区别
- progressive disclosure
- 如何避免基础 prompt 过大
- 任务特定知识如何加载

### 验收标准

用户输入：

```text
/skill code-review
请审查当前 diff
```

LoopForge 会加载 `code-review` skill 并按其规则工作。

## v0.13 Hooks：生命周期扩展点

### 目标

让 LoopForge 具备可扩展的 harness 生命周期事件。

### 要做

- before_agent_turn
- after_agent_turn
- before_tool_call
- after_tool_call
- before_file_write
- after_file_write
- hook config
- hook log

### 学习重点

- harness 如何开放扩展点
- hooks 和 tools 的区别
- 如何让外部逻辑插入 agent runtime
- 自动化和安全边界

### 验收标准

可以配置：

```json
{
  "hooks": {
    "after_file_write": "npm run format"
  }
}
```

文件修改后自动执行格式化，或至少记录 hook 事件。

## v0.14 Read-only Subagent：最小子 Agent

### 目标

引入 subagent，但只做只读场景，避免一开始复杂化。

### 要做

- `runSubagent`
- subagent system prompt
- 只允许 read / grep / glob
- subagent result summary
- 主 agent 调用 subagent
- 最大轮数限制

### 学习重点

- 为什么需要 subagent
- 上下文隔离
- 并行探索
- 主 agent 与子 agent 的职责边界
- subagent 不是“多个模型聊天”，而是 harness orchestration

### 验收标准

用户输入：

```text
请分别搜索认证、路由、数据库相关代码，并总结可能相关的文件。
```

LoopForge 能启动多个只读 subagent 分别搜索，然后主 agent 汇总结果。

## v0.15 Minimal TUI：终端交互界面

### 目标

在核心能力稳定后，再改善终端体验。

### 要做

- chat 区域
- tool call 区域
- todo 区域
- diff preview 区域
- status line
- approve / reject 操作
- keyboard shortcuts
- 定义 `UiEvent` / `CliEvent`，将运行时事件转换为用户可见的展示事件
- 区分 `SessionLogEvent` 和 UI event：前者用于持久化 / replay，后者用于实时展示 / 交互
- 定义 `InteractionPort`，将 CLI / TUI / Web / SDK 等入口交互层与 harness runtime 解耦

### 学习重点

- CLI 和 TUI 的区别
- agent 工具调用如何可视化
- 用户如何在长任务中保持控制感
- 终端产品体验设计

### 验收标准

LoopForge 不再只是流式打印，而是有基本终端布局。

## v0.15.1 Plan Mode：只读规划模式

### 目标

引入用户可切换的 **Plan Mode**（对齐 Claude Code 的同名功能）：进入后 agent
只读、不写，让用户在大改动前先审阅方案，方案批准后才退出模式开始动手。

这是 harness 第一次引入"运行模式"（Mode）这个抽象——不是加一个新工具，而是
**根据模式约束整个 agent 的行为**。

### 前置依赖

- v0.9 结构化 Todo（Plan 输出用 Todo 格式承载最自然）
- v0.15 Minimal TUI（模式切换需要视觉状态，status line 显示"当前模式"）

### 要做

- **Mode 抽象**：在 harness 引入 `AgentMode` 概念，`normal` / `plan` 两种
- **工具集运行时切换**：Plan Mode 下 ToolRegistry 只暴露只读工具（read_file /
  grep / list_files / glob / web_search / web_fetch），edit_file / write_file /
  bash / update_todo 不注册
- **`ExitPlanMode` 工具**：Plan Mode 下模型用它提交"计划"给用户审阅
- **计划展示 & 审批 UI**：TUI 里展示计划文档 + 用户输入 [Approve/Reject]
- **模式切换命令**：`/plan` 进入 Plan Mode，`ExitPlanMode` + 用户批准后自动退出
- **Status line 显示当前模式**：让用户随时知道自己在哪个模式
- **session log 记录模式切换事件**：进入 / 退出 Plan Mode 都写入日志

### 学习重点

- 什么是"运行模式"——harness 层的行为约束机制
- Mode 和 Permission 的区别：Permission 是"这个操作要不要允许"，Mode 是
  "整个 agent 现在能不能这么想"
- 为什么"研究 vs 执行"要分开：让用户审阅方案的价值
- 工具集运行时切换会踩什么坑（ToolRegistry 状态、session log 兼容）

### 验收标准

用户可以：

```bash
> /plan 帮我重构整个 auth 模块

[进入 Plan Mode]
Status: 🔍 Plan Mode（只读）

Agent: 我来看一下现有代码...
[Agent 读了 auth.ts / login.tsx / middleware/auth.ts...]

Agent: 我建议按以下步骤重构：
  1. 拆分 auth.ts 为 authClient.ts / authServer.ts
  2. 抽 JWT 逻辑到独立文件
  3. 加中间件层
  4. 每步写测试
  5. 最后跑 CI

  预计影响 12 个文件。是否批准？

[Approve/Reject/Refine]: Approve

[退出 Plan Mode]
Status: 💻 Normal Mode

Agent: 好的，我开始按计划执行...
[开始 update_todo 追踪进度，动手改代码]
```

### 为什么放在 v0.15.1 而不是 v0.9

- v0.9 只做 Todo（结构化任务清单），已经足够复杂
- Plan Mode 涉及"运行模式切换"，是新的抽象层，改动量大
- TUI（v0.15）之后做体验最好——status line 天然承载模式状态显示
- 提前做会让 v0.9 拖泥带水，违反"先做透一个"原则

## v0.16 开源可用版本

### 目标

形成第一个可以公开推荐别人试用的版本。

### 要做

- 安装文档
- 快速开始
- 示例项目
- 安全说明
- 常见问题
- Roadmap
- Contributing
- Issue templates
- Release notes
- 完整 Windows shell 支持：Git Bash 路径探测（`C:\Program Files\Git\...`）、WSL 调用、路径转换（`C:\foo` ↔ `/c/foo`）、`npm` → `npm.cmd` 适配、PowerShell provider（`ShellType` 扩 `"powershell"`）、Windows 进程树终止语义（需在真实 Windows 环境验证）。在此之前 bash 工具主要面向 macOS / Linux 与 Git Bash 终端内的 Windows，纯 Windows 下清晰报错提示安装 Git Bash / WSL（详见 [跨平台命令执行设计原则](architecture/shell-execution.md)）。

### 学习重点

- 开源项目维护
- 文档驱动开发
- 用户反馈闭环
- 如何把学习项目变成可用工具

### 验收标准

一个新用户可以通过 README 在 10 分钟内安装并运行 LoopForge，完成一次简单代码阅读或文件修改任务。

# 中长期路线

## v1.0 Local Coding Agent

目标：稳定的本地 coding agent。

能力：

- 稳定 agent loop
- 文件读写编辑
- bash / test
- 权限系统
- session resume
- context manager
- memory
- skills
- hooks
- subagent

这是第一个真正意义上的主版本。

## v1.1 Security Hardening / OS-level Shell Sandbox：系统级安全增强

目标：在本地 coding agent 核心能力稳定后，为 `bash` tool 提供更强的系统级隔离能力，降低高自动化场景下命令误删文件、读取敏感目录、访问网络或占用系统资源的风险。

这不是 v0.6 的目标，也不是 v0.6.2 Bash Safety Hardening 的替代品。v0.6.2 先做实用级安全增强；这一阶段再评估容器、系统 sandbox 或远程隔离执行方案。

能力：

- OS-level sandbox backend 评估，例如 Docker / bubblewrap / firejail / nsjail / macOS sandbox profile / Windows Job Object
- workspace-only 文件系统视图
- 默认禁网或按权限开启网络
- 临时 HOME 目录
- 环境变量白名单和 secret redaction
- CPU / memory / process 数量限制
- 进程树隔离和清理
- sandbox profile 配置
- sandbox failure fallback 策略

学习重点：

- 实用级命令 hardening 和系统级 sandbox 的边界
- 文件系统、网络、环境变量、进程资源如何分别隔离
- 为什么 shell 命令比 workspace 文件工具更难限制
- 跨平台 sandbox 能力差异
- 安全隔离和本地开发体验之间的权衡

参考实现：成熟 harness（如 Claude Code）已有完整的 OS-level sandbox，可作为调研起点——它在 Linux/WSL2 用 bubblewrap（`bwrap`）做命名空间隔离、macOS 用系统 Seatbelt（sandbox-exec）机制，并通过本地 socket 代理管控沙箱内网络访问；依赖外部系统工具（需 `apt install bubblewrap socat` 等）、跨平台差异大（WSL1 不支持），是一个独立子系统。这也印证了把它放到 v1.1、而非并入 v0.6.2 实用级 hardening 的取舍。

## v1.2 Provider Factory：多模型服务支持

目标：在核心本地 coding agent 能力稳定后，正式支持多个模型服务，并验证 `LlmProvider` 抽象是否能隔离不同 provider 的认证、消息格式、streaming 和 tool calling 差异。

能力：

- provider factory / provider registry
- provider-specific config
- 第二个真实 provider adapter
- provider capability 描述
- 大型 provider SDK 的按需加载
- provider 初始化错误提示
- 多 provider 创建逻辑测试

学习重点：

- 工厂函数、注册表和简单 switch 的适用边界
- 不同模型服务认证方式和 tool calling 协议差异
- common config 与 provider-specific config 如何分层
- 如何保证新增 provider 不影响 agent loop、tool system、workspace 和 session log

## v1.3 MCP 支持

目标：支持标准外部工具生态。

能力：

- MCP client
- MCP tool discovery
- MCP tool execution
- MCP permission
- MCP server config

学习重点：

- 标准工具协议
- 外部工具安全
- tool schema 动态加载

## v1.4 Plugin System

目标：让社区可以扩展 LoopForge。

能力：

- local plugin
- custom tool
- custom skill
- custom hook
- plugin manifest

## v1.5 Project Index

目标：提升大项目理解能力。

能力：

- 文件索引
- symbol index
- dependency graph
- incremental update
- search ranking

## v1.6 IDE Integration

目标：进入编辑器工作流。

能力：

- VSCode extension
- diff apply
- selection context
- diagnostics context
- terminal bridge

## v1.7 Advanced Agent Orchestration

目标：支持更复杂的 agent 协作。

能力：

- 多 subagent
- reviewer agent
- test agent
- planner agent
- verifier agent
- workflow orchestration

# 个人学习顺序

建议个人实现时严格按照以下顺序推进：

```text
1. Streaming Chat
2. Manual Tool Loop
3. read_file
4. grep / glob
5. edit_file
6. permission gate
7. bash
8. test verify loop
9. web search / fetch
10. bash safety hardening
11. session persistence
12. context manager
13. todo
14. git workflow
15. memory
16. skills
17. hooks
18. subagent
19. TUI
20. provider creation cleanup
21. OS-level shell sandbox
22. multi-provider factory
23. MCP
```

不要跳过第 2 步。**Manual Tool Loop 是这个项目最重要的学习节点。**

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

不要把 LoopForge 的第一目标设为“做一个很好用的 Claude Code 替代品”。

LoopForge 的第一目标应该是：

> 用渐进式方式，把 coding agent harness 的核心机制全部亲手实现一遍。

只要按这个路线推进，哪怕每个模块第一版都很薄，这个项目也会非常有价值。因为它会完整覆盖一个 coding agent 从输入、推理、工具、权限、上下文、记忆、会话到扩展的全链路。
