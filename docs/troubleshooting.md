# 故障排查

> 最后更新：agent-loom v0.17.0-beta.0

第一步永远是跑自检：

```bash
warpcode doctor --skip-network   # 或 npm run dev -- doctor
```

## 错误信息对照

| 错误信息 | 原因 | 解决方法 |
|----------|------|----------|
| `Missing AgentLoom LLM configuration... Missing: AGENT_LOOM_API_KEY` | 没配 API Key | `cp .env.example .env`，填入三项必填变量 |
| `Unsupported AGENT_LOOM_PROVIDER: xxx` | provider 值写错 | 用 `openai-compatible`（默认）或 `custom` |
| `No supported shell (bash/zsh) found` | 找不到 shell | macOS/Linux 装 bash；Windows 装 Git Bash 或 WSL2 |
| `Authentication failed (401)` | API Key 错误或过期 | 检查 `.env` 里的 key，确认没有多余空格/引号 |
| `ECONNREFUSED` / `fetch failed` | 连不上 baseUrl | 检查 `AGENT_LOOM_BASE_URL`、网络代理、本地模型是否启动 |
| `Path is outside workspace root` | 试图访问工作区外的文件 | 把项目作为 workspace root 启动，或把文件移进来 |
| `Plan Mode is active...` | Plan Mode 下调用了写工具 | 先审阅计划，批准退出 Plan Mode 后再改文件 |
| `No supported shell found on Windows` | Windows 上没装 bash 环境 | 装 Git for Windows 或 `wsl --install` |

## 常见问题

### `npm install` 失败

- 确认 Node 版本 ≥ 22：`node -v`
- 网络问题可换 npm 镜像：`npm config set registry https://registry.npmmirror.com`

### 启动后一直卡在 "Thinking"

- 检查模型服务是否可达：`warpcode doctor`
- 可能是 API Key 额度不足或 baseUrl 错误
- 按 `Ctrl+C` 中断当前生成

### Windows 上 bash 命令路径不对

AgentLoom 会根据 shell 类型自动转换路径（Git Bash `/c/...`、WSL `/mnt/c/...`）。如果出错：
- 确认用的是 Git Bash 或 WSL，不是 CMD
- 用 `AGENT_LOOM_SHELL=git-bash`（或 `wsl`/`powershell`）强制指定
- PowerShell 是实验性支持，bash 语法（`&&`、`grep`）可能不工作

### 模型生成的命令一直被拒绝

- 危险命令（`sudo`、`rm -rf` 等）会被硬拒绝，这是设计如此
- 用 `/mode acceptEdits` 自动批准文件编辑（bash 仍确认）
- 只在可信/隔离环境用 `/mode bypassPermissions`

### Session 文件损坏

JSONL 有坏行时，reader 会跳过坏行继续加载而不是崩溃。如果某个 session 无法恢复，直接删除 `.agentloom/sessions/<id>.jsonl` 和对应的 `.meta.json`。

### 全局安装后 `warpcode` 命令找不到

- 确认 npm global bin 在 PATH 里：`npm bin -g`
- 可能需要 `hash -r`（bash）或重开终端
- nvm 用户检查是否用了正确的 Node 版本

## 反馈 bug

以上都没解决？开 GitHub issue 并贴上：

1. `warpcode doctor --json` 的输出
2. 操作系统和版本（`uname -a` 或 `winver`）
3. 复现步骤
4. 期望行为 vs 实际行为
5. 相关日志（`.agentloom/sessions/` 下最近的 jsonl）
