# Warpcode

[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#platform-support)
[![Version](https://img.shields.io/badge/version-0.17.0--beta.0-orange)](CHANGELOG.md)

> A from-scratch, local coding agent harness — no LangChain, no managed runtime. Read the source and understand how every part of a coding agent works.

**Warpcode** 是一个用 TypeScript 从零实现的本地编程智能体运行时。它不是聊天机器人，也不是对现成 agent 框架的封装，而是把 Claude Code / opencode 这类工具背后的核心机制（agent loop、tool use、权限系统、上下文管理、session、memory、skills、hooks、subagent）全部亲手实现一遍，目标是成为**可读、可改、可二次构建**的 coding agent harness 参考实现。

---

## 5 分钟快速开始

### 环境要求

- **Node.js 22+**（`node -v` 检查）
- **Git**
- **POSIX shell**：macOS/Linux 自带；Windows 装 [Git for Windows](https://git-scm.com) 或 [WSL2](https://learn.microsoft.com/windows/wsl/install)

### 1. 安装

**npm 全局安装（推荐）：**

```bash
npm install -g warpcode@beta
```

**或从源码运行（开发者）：**

```bash
git clone https://github.com/rushwola/agent-loom.git
cd agent-loom
npm install
```

### 2. 配置 API Key

把 key 放在 `~/.warpcode/.env`（全局安装后任何目录都能用）：

```bash
mkdir -p ~/.warpcode
cat > ~/.warpcode/.env <<'EOF'
WARPCODE_API_KEY=sk-...
WARPCODE_MODEL=your-model-name
WARPCODE_BASE_URL=https://your-openai-compatible-endpoint/v1
EOF
```

Warpcode 使用 **OpenAI-compatible** 协议，可对接任何兼容该协议的模型服务（OpenAI、DeepSeek、Moonshot、本地 vLLM/Ollama 等）。完整配置见 [.env.example](.env.example)。

> 从源码运行的用户：也可以在项目根目录 `cp .env.example .env` 编辑项目级配置。

### 3. 启动

```bash
warpcode            # 全局安装
# 或：npm run dev   # 源码方式
```

首次启动会显示欢迎信息。试试输入：

```
请阅读 src/main.ts，并用一句话告诉我它做了什么。
```

Agent 会请求 `read_file` 权限——TUI 底部按提示批准，它会读取并分析文件。

输入 `/help` 查看所有斜杠命令，`/exit` 退出。

### 4. 诊断问题

如果启动失败：

```bash
warpcode doctor
```

它会检查 Node 版本、API key、shell、目录权限、网络，并给出具体修复建议。加 `--json` 可输出结构化结果（反馈 bug 时贴上）。

### 5. VSCode 扩展

除了 TUI/CLI，Warpcode 也提供 VSCode 扩展：

- 侧边栏 chat 界面，Preact 渲染，流式 Markdown
- 文件读写工具内联 diff 预览，Approve/Deny 按钮
- Bash 命令在 VSCode 终端面板实时显示
- API key 存在 VSCode SecretStorage（加密）
- **中文输入法完美支持**（webview 由 Chromium 处理输入，绕过 macOS Terminal.app 的 IME 闪退 bug）

扩展开发与打包说明见 [vscode/README.md](vscode/README.md)。本地调试按 F5；打 vsix：`npm run package:vscode`。

---

## 它能做什么

- **本地 agent loop**：手动实现的 tool-use 循环，流式接收模型输出
- **文件工具**：`read_file` / `list_files` / `glob` / `grep`（只读）+ `edit_file` / `write_file`
- **Bash 工具**：在 workspace 内执行命令，支持超时、输出截断、两阶段确认；危险命令（`rm -rf /`、`sudo` 等）硬拒绝
- **权限系统**：`default` / `acceptEdits` / `plan` / `bypassPermissions` / `dontAsk` 五种模式，每条命令按风险分级
- **Plan Mode**：只读规划模式，先探索再提交计划，批准后才动手
- **Session 持久化**：JSONL 会话日志，支持 `session list` / `resume` / `replay`
- **上下文管理**：自动 token 估算、按 API round 裁剪、工具结果压缩
- **Todo 任务追踪**：结构化任务列表，模型可规划和更新进度
- **Project Instructions**：自动发现并加载 `AGENTS.md`，支持父目录级联和全局配置
- **Auto-Memory**：模型提议、用户确认，写入项目本地记忆
- **Skills**：内置四个技能 + 项目级 `.warpcode/skills/`，按任务激活
- **Hooks**：生命周期扩展点（before/after tool call、file write、user turn）
- **Read-only Subagent**：并行只读子 agent，隔离上下文，只回传摘要
- **TUI**：基于 Ink 的终端界面（流式输出、tool call 展示、diff 预览、权限审批）
- **VSCode 扩展**：侧边栏 chat、内联 diff 审批、bash 终端集成（见 [vscode/README.md](vscode/README.md)）

## 它不是什么

- 不是一个"通用 agent 平台"——专注编码任务
- 不使用 LangChain / AutoGen / CrewAI 等 agent 框架
- 不做 OS 级沙箱（v1.1 规划中）；`bypassPermissions` 模式下不要跑不可信代码
- 不绑定特定模型服务商——任何 OpenAI-compatible endpoint 都行
- v0.17 是 beta 版本，PowerShell 支持为实验性，Windows 推荐 Git Bash 或 WSL2

## 基本用法

### TUI 操作

启动后默认进入 TUI（Ink 终端界面）：

- 直接输入消息回车发送
- `Shift+Enter` 换行
- `Shift+Tab` 循环切换权限模式
- 工具调用需要批准时按提示键确认/拒绝

### 斜杠命令

| 命令 | 作用 |
|------|------|
| `/help` | 显示帮助 |
| `/exit` | 退出 |
| `/clear` | 清空当前会话历史 |
| `/plan [text]` | 进入 Plan Mode（只读规划） |
| `/normal` | 回到默认权限模式 |
| `/mode <name>` | 切换到指定模式 |
| `/skill list` | 列出可用技能 |
| `/skill <name>` | 加载技能 |
| `/skill unload` | 卸载当前技能 |

### 权限模式

| 模式 | 行为 |
|------|------|
| `default` | 每个副作用操作都确认（安全默认） |
| `acceptEdits` | 文件编辑自动批准，bash/网络仍确认 |
| `plan` | 只读，禁止任何写操作 |
| `bypassPermissions` | 全部自动放行（**危险**） |
| `dontAsk` | 非交互，需要确认的操作自动拒绝 |

### CLI 模式

```bash
# 传统行模式（非 TUI）
npm run dev -- cli

# 会话管理
npm run dev -- session list
npm run dev -- session resume <session-id>
npm run dev -- session replay <session-id>
```

## 配置

所有配置通过环境变量，完整列表见 [.env.example](.env.example)：

| 变量 | 必填 | 作用 |
|------|------|------|
| `WARPCODE_API_KEY` | ✅ | 模型服务 API Key |
| `WARPCODE_MODEL` | ✅ | 模型名 |
| `WARPCODE_BASE_URL` | ✅ | OpenAI-compatible endpoint |
| `WARPCODE_PROVIDER` | 选填 | `openai-compatible`（默认）或 `custom` |
| `WARPCODE_CONTEXT_WINDOW` | 选填 | 覆盖 context window 大小 |
| `WARPCODE_WEB_SEARCH_PROVIDER` | 选填 | 启用网络检索（`tavily`） |
| `WARPCODE_WEB_SEARCH_API_KEY` | 选填 | 搜索服务 API Key |
| `WARPCODE_DISABLE_MEMORY` | 选填 | 设 `1` 禁用记忆 |
| `WARPCODE_DISABLE_HOOKS` | 选填 | 设 `1` 禁用 hooks |
| `WARPCODE_SHELL` | 选填 | `auto`（默认）/ `bash` / `git-bash` / `wsl` / `powershell` |

`.env` 文件会从两个位置加载：当前工作目录的 `.env`（项目级）和 `~/.warpcode/.env`（全局兜底）。全局安装后把 API Key 放在 `~/.warpcode/.env` 即可在任何项目下使用。

## 平台支持

| 平台 | Shell | 状态 | 备注 |
|------|-------|------|------|
| macOS | zsh/bash | ✅ 一等支持 | 作者主开发环境 |
| Linux | bash | ✅ 一等支持 | Ubuntu/Fedora |
| Windows | Git Bash | ✅ 支持 | **推荐**：安装 [Git for Windows](https://git-scm.com) |
| Windows | WSL2 | ✅ 支持 | 按 Linux 处理；建议把项目放在 `~/` 而非 `/mnt/c/` |
| Windows | PowerShell | ⚠️ 实验性 | 能跑简单命令，bash 语法不保证 |
| Windows | CMD | ❌ 不支持 | 请用 Git Bash 或 WSL |

可通过 `WARPCODE_SHELL` 环境变量强制指定 shell。

## 项目架构

Warpcode 采用三层架构：

```
┌──────────────────────────────────────────┐
│  交互入口 (src/entrypoints/)             │
│  TUI (Ink) / CLI (readline) / VSCode     │
│  只依赖 src/runtime/，不直接 import 内核  │
└─────────────────┬────────────────────────┘
                  ↓ createRuntime()
┌──────────────────────────────────────────┐
│  Runtime 契约层 (src/runtime/)           │
│  AgentRuntime + TypedEventEmitter       │
│  harness 对外唯一 public API             │
└─────────────────┬────────────────────────┘
                  ↓ 内部使用
┌──────────────────────────────────────────┐
│  内核 (agent/prompt/memory/tools/...)   │
└──────────────────────────────────────────┘
```

**构建产物**（两个独立发布物）：

| 产物 | 目录 | 构建命令 | 用途 |
|------|------|---------|------|
| npm 包 `warpcode` | 根 `dist/` | `npm run build` | CLI/TUI，`npm install -g warpcode` |
| VSCode 扩展 vsix | `vscode/dist/` | `npm run build:vscode` | 侧边栏 chat，`code --install-extension` |

两个产物共享同一份 runtime/内核代码，只是入口和打包方式不同。构建产物都不进 git（见 `.gitignore`）。

详见 [docs/architecture.md](docs/architecture.md)。

## 文档

| 文档 | 内容 |
|------|------|
| [快速开始](docs/quickstart.md) | 安装、配置、第一个任务的详细步骤 |
| [配置参考](docs/configuration.md) | 所有环境变量、`.warpcode/` 目录结构 |
| [使用手册](docs/usage.md) | TUI/CLI 操作、斜杠命令、权限模式 |
| [安全说明](docs/security.md) | 权限模型、secret 脱敏、信任边界 |
| [FAQ](docs/faq.md) | 常见问题 |
| [故障排查](docs/troubleshooting.md) | 错误信息对照和解决方法 |
| [设计哲学](docs/philosophy.md) | 为什么从零写、不做什么 |
| [架构总览](docs/architecture.md) | 三层架构、模块职责 |
| [Roadmap](docs/roadmap.md) | 版本规划 |
| [阶段设计文档](docs/stages/) | 每个版本的设计决策记录 |

## 贡献

欢迎贡献！请先读 [CONTRIBUTING.md](CONTRIBUTING.md)——尤其注意：

- 代码注释用**中文**
- **不引入 agent 框架**（LangChain 等）
- 新功能要有测试，bug 修复要加回归测试
- 大改动先开 issue 讨论

## License

[MIT](LICENSE)
