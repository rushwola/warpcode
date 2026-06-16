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

### 学习重点

- 子进程管理
- 命令超时
- 长输出处理
- 测试失败反馈给模型
- 真实 coding agent 的 verify loop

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

## v0.7 Session Persistence：会话持久化与恢复

### 目标

让 LoopForge 不只是一次性工具，而是一个可恢复、可调试的 agent runtime。

### 要做

- JSONL transcript
- session id
- session metadata
- tool call log
- usage log
- resume session
- replay session
- crash recovery 初版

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

- token estimate
- message trimming
- tool result compression
- summary message
- 保留当前任务状态
- 保留最近 N 轮
- 保留 todo / plan
- 上下文超限前触发压缩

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

## v0.9 Plan & Todo：任务状态管理

### 目标

让 LoopForge 在长任务中显式维护计划和进度。

### 要做

- todo state
- plan display
- `update_todo` tool
- 当前任务状态注入 context
- 最终总结引用 todo 完成情况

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

## v0.10 Memory：本地长期记忆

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

## v0.11 Skills：任务技能机制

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

## v0.12 Hooks：生命周期扩展点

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

## v0.13 Read-only Subagent：最小子 Agent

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

## v0.14 Minimal TUI：终端交互界面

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

## v0.15 开源可用版本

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

## v1.1 Provider Factory：多模型服务支持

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

## v1.2 MCP 支持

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

## v1.3 Plugin System

目标：让社区可以扩展 LoopForge。

能力：

- local plugin
- custom tool
- custom skill
- custom hook
- plugin manifest

## v1.4 Project Index

目标：提升大项目理解能力。

能力：

- 文件索引
- symbol index
- dependency graph
- incremental update
- search ranking

## v1.5 IDE Integration

目标：进入编辑器工作流。

能力：

- VSCode extension
- diff apply
- selection context
- diagnostics context
- terminal bridge

## v1.6 Advanced Agent Orchestration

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
9. session persistence
10. context manager
11. todo
12. memory
13. skills
14. hooks
15. subagent
16. TUI
17. provider creation cleanup
18. multi-provider factory
19. MCP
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
