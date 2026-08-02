# 快速开始

> 最后更新：warpcode v0.17.0-beta.1

本文带你从零跑起 Warpcode，完成第一次代码阅读任务。预计 5~10 分钟。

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

## 2. 安装 Warpcode

两种方式二选一：

### 方式 A：npm 全局安装（推荐普通用户）

```bash
npm install -g warpcode@beta
```

安装完成后，任何目录下都能直接用 `warpcode` 命令。升级用同样的命令重装即可。

### 方式 B：从源码运行（开发者）

```bash
git clone https://github.com/rushwola/agent-loom.git
cd agent-loom
npm install
```

后续命令用 `npm run dev -- ...` 代替 `warpcode ...`。

## 3. 配置 API Key

Warpcode 使用 **OpenAI-compatible** 协议，可对接任何兼容该协议的模型服务（OpenAI、DeepSeek、Moonshot、本地 Ollama/vLLM 等）。

### 全局配置（推荐）

把 key 放在 `~/.warpcode/.env`，这样在任何项目目录下都能用：

```bash
mkdir -p ~/.warpcode
cat > ~/.warpcode/.env <<'EOF'
WARPCODE_API_KEY=sk-your-key
WARPCODE_MODEL=your-model-name
WARPCODE_BASE_URL=https://your-provider/v1
EOF
```

### 项目级配置（可选）

如果想让某个项目用不同的 key/model，在项目根目录放一个 `.env`：

```bash
cp /path/to/global-install/.env.example .env   # 从源码目录复制，或手动创建
# 编辑 .env 填入配置
```

项目级 `.env` 会覆盖全局配置。

### 常见服务端配置示例

```env
# OpenAI
WARPCODE_API_KEY=sk-...
WARPCODE_MODEL=gpt-4o
WARPCODE_BASE_URL=https://api.openai.com/v1

# DeepSeek
WARPCODE_API_KEY=sk-...
WARPCODE_MODEL=deepseek-chat
WARPCODE_BASE_URL=https://api.deepseek.com/v1

# 本地 Ollama
WARPCODE_API_KEY=ollama
WARPCODE_MODEL=qwen2.5-coder:7b
WARPCODE_BASE_URL=http://localhost:11434/v1
```

### 验证配置

```bash
warpcode doctor
```

（源码方式：`npm run dev -- doctor`）

全部 `[✓]` 就继续。有 `[✗]` 按提示修复，或查 [troubleshooting.md](troubleshooting.md)。

## 4. 启动

```bash
warpcode
```

首次启动会看到欢迎信息和一个输入框。直接输入你的第一个任务：

```
请阅读 src/main.ts，并用一句话告诉我它做了什么。
```

Agent 会请求 `read_file` 权限——TUI 底部会显示批准/拒绝提示，按对应键确认。随后你会看到流式输出的分析结果。

如果想用传统命令行模式（非 Ink TUI）：

```bash
warpcode cli
```

## 5. 试试示例项目

在自己的项目里跑之前，可以先用内置示例练手。示例在源码目录的 `examples/hello-warpcode/`；全局安装的用户可以从 GitHub 下载或直接在任意目录试：

```bash
# 源码方式
npm run dev -- --cwd examples/hello-warpcode
```

示例项目的 README 里列了三个递进任务（阅读代码 → 修 bug + 加测试 → 加新功能）。

## 6. 常用命令

在会话里输入斜杠命令：

| 命令 | 作用 |
|------|------|
| `/help` | 列出所有斜杠命令 |
| `/plan <task>` | 进入只读规划模式，agent 先探索再出计划，批准后才执行 |
| `/mode acceptEdits` | 文件编辑自动批准（bash 仍会确认） |
| `/mode bypassPermissions` | 全部自动放行（**仅在可信代码上用**） |
| `/clear` | 清空当前对话 |
| `/skill list` | 列出可用技能 |
| `/exit` | 退出 |

会话外：

```bash
warpcode doctor                # 诊断配置问题
warpcode doctor --json         # 结构化输出（反馈 bug 时贴上）
warpcode session list          # 列出历史会话
warpcode session resume <id>   # 恢复某个会话
```

## 7. 下一步

- [使用手册](usage.md) — TUI 操作、权限模式、斜杠命令完整列表
- [配置参考](configuration.md) — 所有环境变量和 `.warpcode/` 目录说明
- [安全说明](security.md) — 权限模型、secret 脱敏、信任边界
- [FAQ](faq.md)
- [故障排查](troubleshooting.md)
