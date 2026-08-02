# 快速开始

> 最后更新：agent-loom v0.17.0-beta.0

本文带你从零跑起 AgentLoom，完成第一次代码阅读任务。预计 5~10 分钟。

## 1. 环境准备

| 依赖 | 版本 | 检查命令 |
|------|------|----------|
| Node.js | ≥ 22 | `node -v` |
| Git | 任意近期版本 | `git --version` |
| Shell | bash/zsh（macOS/Linux）、Git Bash/WSL2（Windows） | `bash --version` |

没有 Node 22？用 [nvm](https://github.com/nvm-sh/nvm) 装：

```bash
nvm install 22
nvm use 22
```

Windows 用户推荐安装 [Git for Windows](https://git-scm.com)（自带 Git Bash），或 [WSL2](https://learn.microsoft.com/windows/wsl/install)。PowerShell 支持为实验性。

## 2. 安装

```bash
git clone https://github.com/rushwola/agent-loom.git
cd agent-loom
npm install
```

## 3. 配置 API Key

```bash
cp .env.example .env
```

编辑 `.env`，填入三项必填配置：

```env
AGENT_LOOM_API_KEY=sk-your-key
AGENT_LOOM_MODEL=your-model-name
AGENT_LOOM_BASE_URL=https://your-provider/v1
```

AgentLoom 使用 **OpenAI-compatible** 协议，可对接：

- OpenAI 官方：`https://api.openai.com/v1`
- DeepSeek：`https://api.deepseek.com/v1`
- Moonshot / Kimi、通义千问、智谱等国内服务商（各自的 OpenAI 兼容端点）
- 本地 vLLM / Ollama / LM Studio：`http://localhost:11434/v1`（Ollama 示例）

跑一下自检验证配置：

```bash
npm run dev -- doctor
```

全部 `[✓]` 就可以继续。有 `[✗]` 按提示修复，或参考 [troubleshooting.md](troubleshooting.md)。

## 4. 启动

```bash
npm run dev
```

首次启动会看到欢迎信息和一个输入框。直接输入你的第一个任务：

```
请阅读 src/main.ts，并用一句话告诉我它做了什么。
```

Agent 会请求 `read_file` 权限——TUI 底部会显示批准/拒绝提示，按对应键确认。随后你会看到流式输出的分析结果。

## 5. 试试更多任务

在自己的项目里跑之前，可以先用内置示例练手：

```bash
cd examples/hello-agentloom
# 回到 agent-loom 根目录启动，让 agent 在示例项目里工作
cd ../..
npm run dev -- --cwd examples/hello-agentloom
```

示例项目的 README 里列了三个递进任务。

常用命令：

- `/help` — 列出所有斜杠命令
- `/plan <task>` — 进入只读规划模式，agent 先探索再出计划
- `/mode acceptEdits` — 文件编辑自动批准（bash 仍会确认）
- `/clear` — 清空当前对话
- `/exit` — 退出

## 6. 下一步

- [使用手册](usage.md) — TUI 操作、权限模式、斜杠命令完整列表
- [配置参考](configuration.md) — 所有环境变量和 `.agentloom/` 目录说明
- [安全说明](security.md) — 权限模型、secret 脱敏、信任边界
- [FAQ](faq.md)
