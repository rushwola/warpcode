# LoopForge

## 产品定位

**LoopForge** 是一个从零实现的、面向编程任务的本地开源 Agent Harness 产品。

它不是一个普通聊天机器人，也不是基于现成 agent 框架封装出来的工具，而是一个用于学习和实践 agent harness 全链路技术的编程智能体运行时。项目目标是通过亲手实现一个简化版的 Claude Code / opencode，理解并掌握 coding agent 背后的核心机制。

LoopForge 初期会以本地 CLI / TUI 的形式运行。用户可以在终端中向它提出编程任务，例如阅读代码、分析项目、修改文件、运行测试、解释错误、生成补丁等。

作为开源项目，LoopForge 更强调可读性、可解释性和可扩展性。它希望成为一个开发者可以阅读、修改、实验和二次构建的 coding agent harness 参考实现。

## 项目初心

本项目的初心是：

> 从零裸写一个面向编程领域的 Agent Harness，完整走通 agent loop、tool use、权限控制、上下文管理、session、memory、skills、subagent、hooks 等关键技术链路。

这里的“裸写”意味着：

- 不使用 LangChain、LlamaIndex、AutoGen、CrewAI 等 agent / harness 框架。
- 不使用任何托管式 agent runtime。
- 不让框架接管 agent loop、tool execution 或 context management。
- 只将模型官方 SDK 作为底层 API 通信层。
- Harness 的核心运行机制全部在本项目中自行实现。

本项目更关注“理解和构建 agent harness 的本质”，而不是快速拼装一个 demo。

LoopForge 也希望通过开源的方式，把 coding agent harness 的关键实现过程暴露出来，让开发者能够理解这类工具是如何从底层运转的，而不是只看到一个黑盒产品。

## 产品目标

LoopForge 的目标是成为一个轻量但完整的本地编程 Agent 雏形。

它应该能够：

- 理解用户提出的编程任务。
- 读取和搜索当前代码仓库。
- 分析代码结构和问题原因。
- 制定简单的执行计划。
- 编辑文件并展示修改差异。
- 在关键操作前请求用户确认。
- 执行测试、lint、构建等命令。
- 根据工具执行结果继续推理和修复。
- 保存会话记录，并支持后续恢复。
- 逐步支持 memory、skills、hooks、subagent 等 harness 能力。

初版不追求功能复杂，而是追求**架构完整**：每个 coding agent 必备的核心模块都应该有一个最小实现。

## 技术栈

LoopForge 计划使用 **TypeScript / Node.js** 实现。

选择 TypeScript 是因为 LoopForge 是一个本地开发者工具，需要良好的 CLI / TUI 生态、流式异步处理能力、JSON schema / tool 定义体验、MCP 与编辑器集成能力，同时也需要在快速迭代和长期可维护性之间取得平衡。

初期推荐技术栈：

- **Language**: TypeScript
- **Runtime**: Node.js 22+
- **Package Manager**: npm
- **CLI**: commander / cac
- **TUI**: 初期使用 readline，后续可演进到 ink
- **Schema**: zod / JSON Schema
- **LLM SDK**: 官方模型 SDK，仅作为 API 通信层
- **Process**: node:child_process / execa
- **File System**: node:fs/promises
- **Search**: ripgrep / fast-glob
- **Persistence**: 初期使用 JSONL，后续可演进到 SQLite
- **Test**: vitest

LoopForge 不会使用任何 agent / harness 框架。模型 SDK 只负责发送请求、接收流式响应和处理底层 API 通信；agent loop、tool execution、permissions、context management 等核心 harness 能力都由项目自身实现。

## 开发命令

当前项目使用 npm 管理依赖。

```bash
npm install
npm run dev
npm test
npm test -- --run
npm run typecheck
```

命令说明：

- `npm install`：安装项目依赖。
- `npm run dev`：默认启动 **TUI 模式**（终端图形界面），单流式布局，参考 Claude Code 交互体验。支持多行输入、鼠标滚轮滚动、工具调用内联展示、流式回复。需要在真实终端中运行（不支持管道 stdin）。
- `npm run dev -- --cli`：切换到传统 **CLI 模式**（线性流式输出）。`npm run dev -- cli` 等价。
- `npm run dev -- --name <name>`：启动时指定会话名称（跳过"继续上次会话"提示）。
- `npm run dev -- --cwd <path>`：指定工作目录。
- `npm run dev -- session list`：列出历史会话（始终使用 CLI 模式输出）。
- `npm run dev -- session resume <id>`：恢复指定会话（默认 TUI 模式，加 `--cli` 使用 CLI）。
- `npm run dev -- session replay <id>`：回放指定会话（始终使用 CLI 模式）。
- `npm test`：以 watch 模式运行测试。
- `npm test -- --run`：单次运行全部测试，适合提交前验证。
- `npm run typecheck`：执行 TypeScript 类型检查。
- `npm run dev -- --cwd /Users/rushwola/code_space/test01` : 指定tui并且指定工作目录

### TUI 快捷键

TUI 模式下支持以下快捷键：

| 按键 | 功能 |
|------|------|
| `Enter` | 发送消息 |
| `Shift+Enter` | 换行（多行输入） |
| `↑` / `↓` | 浏览输入历史（在输入框中） |
| `←` / `→` | 光标移动 |
| `Home` / `End` | 光标跳到行首/行尾 |
| `Backspace` | 删除光标前字符 |
| `Ctrl+U` | 清空输入 |
| `PageUp` / `PageDown` | 滚动消息历史 |
| `End` | 滚回到底部（跟随新消息） |
| `A` / `D` | 权限确认时批准/拒绝 |
| `Ctrl+C` | 退出 |
| 鼠标滚轮 | 滚动消息 |

斜杠命令：`/exit`（退出）、`/clear`（清空对话）、`/skill list`（列出技能）、`/skill <name>`（加载技能）、`/skill unload`（卸载技能）。

### Plan Mode（规划模式）

Plan Mode 是只读规划模式，适合"先想清楚再动手"的大任务（重构、多文件改动、新功能）。进入后 agent 只能读取和搜索代码，不能编辑文件或执行写操作。

**使用方式：**

```bash
# 方式 1：先进入 Plan Mode，再描述任务
npm run dev
> /plan 帮我重构整个 auth 模块

# 方式 2：在普通对话中用 /plan 命令切换
> /plan
```

**Plan Mode 的工作流程：**

1. Agent 用只读工具（read_file、glob、grep、list_files）探索代码库
2. Agent 用 `update_todo` 列出分步计划
3. Agent 调用 `exit_plan_mode` 提交计划摘要
4. TUI 显示计划审批卡片（计划全文 + Todo 步骤）
5. 用户按 `A` 批准或 `D` 拒绝
6. 批准后自动退出 Plan Mode，agent 按 Todo 逐项执行
7. 拒绝后留在 Plan Mode，agent 修改计划重新提交

**手动切换模式：**

| 命令 | 作用 |
|------|------|
| `/plan` | 进入 Plan Mode（只读规划） |
| `/plan <任务描述>` | 进入 Plan Mode 并立即发送任务 |
| `/normal` | 手动退出 Plan Mode，回到正常模式（不需要审批） |

**状态指示：** Plan Mode 激活时，Spinner 行显示 `⏸ Plan Mode — read-only`，可以随时确认自己处于只读模式。

**注意：**
- Plan Mode 是 session 级别的，新建会话默认回到 normal 模式
- Resume 会话时恢复之前的模式状态
- Plan Mode 下模型也可以主动调用 `enter_plan_mode` 工具进入规划模式

## 本地配置

v0.1 使用 OpenAI-compatible provider adapter 连接模型服务。请复制 [.env.example](.env.example) 为 `.env`，并填写实际配置：

```env
LOOPFORGE_PROVIDER=openai-compatible
LOOPFORGE_API_KEY=<api-key>
LOOPFORGE_MODEL=<model-name>
LOOPFORGE_BASE_URL=<openai-compatible-base-url>
```

配置原则：

- LoopForge 对外只暴露 `LOOPFORGE_*` 配置名。
- 具体模型服务的 API key、base URL、模型名都由 provider adapter 消化。
- `.env` 不应提交到仓库。

## 产品形态

LoopForge 初期是一个本地终端产品。

典型使用方式：

```text
用户：
  修复登录失败时错误提示不显示的问题，并添加测试。

LoopForge：
  1. 搜索 login / auth 相关代码
  2. 读取目标文件
  3. 分析问题原因
  4. 给出修改计划
  5. 编辑文件并展示 diff
  6. 请求用户确认
  7. 运行测试
  8. 根据测试结果继续修复
  9. 总结最终修改
```

它的核心体验类似一个本地编程助手，但重点不是“聊天”，而是通过工具和代码仓库进行真实交互。

## 核心能力

LoopForge 将逐步实现以下能力：

1. **Agent Loop**  
   手写模型调用循环，处理模型输出、工具调用、工具结果回灌和任务终止。

2. **Tool System**  
   当前 v0.7 已提供 `read_file`、`list_files`、`glob`、`grep` 四个只读工作区探索工具，受 Permission Harness 控制、需要 diff preview 的 `edit_file` / `write_file` 文件编辑工具，在工作区根目录执行命令的 `bash` 工具（支持超时、输出截断，非零退出码不视为错误，用于支撑 verify loop；并按命令风险分级——危险命令默认拒绝、联网命令强制确认，命令通过 ShellProvider 执行、环境变量走白名单、输出经 secret 脱敏、超时终止整棵进程树），以及可选的网络检索工具 `web_search` / `web_fetch`（需配置搜索 provider 才启用，抓回内容按不可信数据处理）。v0.7 新增完整会话持久化能力：独立 metadata 文件、会话列表、会话恢复、会话回放，架构重构为 cli/agent/persistence 三层，职责边界清晰。后续阶段会继续加入上下文裁剪/压缩、memory、skills 等能力。

3. **Permission Gate**  
   对文件写入、命令执行、删除、外部副作用等操作进行确认或拦截。

4. **Workspace Management**  
   限制工具只能在当前工作区内操作，集中处理路径安全、目录遍历、默认忽略目录和工具结果大小边界。

5. **Context Management**  
   管理 system prompt、对话历史、工具结果、摘要和长期上下文。

6. **Session Persistence**  
   保存完整会话、工具调用和执行日志，支持调试、回放和恢复。

7. **Memory / Skills / Hooks / Subagents**  
   逐步加入长期记忆、任务技能、生命周期钩子和子 agent 能力。

## 开源定位

LoopForge 计划作为一个开源项目长期演进。

它的开源定位不是“复刻某个商业产品”，而是提供一个从零实现的、结构清晰的本地 coding agent harness。项目希望帮助开发者学习 agent loop、tool use、权限控制、上下文管理、session、memory、skills、subagent 等能力如何组合成一个真实可用的编程智能体。

因此，LoopForge 会优先保持核心实现清晰、模块边界明确、设计意图可解释。初期功能可以很薄，但每个关键模块都应该能被阅读、理解和替换。

## 非目标

LoopForge 初期不会追求：

- 直接复刻 Claude Code 的所有功能。
- 一开始就实现复杂 IDE 插件。
- 一开始就实现云端 sandbox。
- 一开始就支持多用户协作。
- 依赖现成 agent 框架快速搭建。
- 做成单纯的 LLM Chat UI。

它的目标是先搭出一个清晰、可理解、可扩展的 harness 骨架。

## 项目原则

LoopForge 遵循以下原则：

1. **Harness 自主实现**  
   Agent loop、tool execution、permissions、context、memory、skills、subagent 等核心能力都由项目自身实现。

2. **SDK 只作为通信层**  
   模型官方 SDK 仅用于发送请求、接收流式响应和处理底层 API 通信。

3. **本地优先**  
   初期以本地代码仓库、本地文件系统、本地命令执行为核心场景。

4. **安全优先**  
   所有具有副作用的操作都应经过权限策略控制。

5. **先完整，后复杂**  
   初版每个核心模块都可以很薄，但架构位置必须正确。

6. **开源友好**  
   项目实现应尽量保持清晰、可读、可解释，方便开发者学习、调试、扩展和贡献。

## Roadmap

LoopForge 会按照渐进式原则迭代：先跑通最小 agent loop，再逐步加入工具系统、权限、上下文、memory、skills、hooks、subagent 和 TUI。

详见 [docs/roadmap.md](docs/roadmap.md)。当前实现阶段是 [v0.7 Session Persistence](docs/stages/v0.7-session-persistence.md)，重点是会话持久化与恢复：metadata 独立文件、`session list` / `session resume` / `session replay` 子命令、启动时"继续上次会话"提示、分层架构重构（cli/agent/persistence 三层职责清晰）。它仍然不做上下文裁剪/压缩（留待 v0.8），不自动联网、不自动提交。

## 安全说明

LoopForge 会逐步具备读取文件、编辑文件和执行本地命令的能力。

因此，使用 LoopForge 时应遵循以下原则：

- 只在可信任的本地代码仓库中运行。
- 在批准文件写入、删除、命令执行等操作前检查工具调用和 diff。
- 不要向模型上下文、memory 或项目文件中写入 API key、token、密码等敏感信息。
- 所有具有副作用的操作都应通过权限策略控制。

## 开源协议

LoopForge 使用 MIT License 开源。

详见 [LICENSE](LICENSE)。

## 一句话说明

**LoopForge 是一个从零裸写的本地编程 Agent Harness，旨在通过构建简化版 Claude Code，学习 coding agent 核心机制，形成轻量但完整的编程智能体产品。**
