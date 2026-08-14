# FAQ

> 最后更新：warpcode v0.21

## 它和 Claude Code / Cursor / Aider / opencode 的区别？

- **Claude Code / Cursor** 是商业产品；Warpcode 是 MIT 开源、从零手写的学习型实现，代码量小、每个模块都可读
- **Aider** 专注 pair programming 和 diff 编辑；Warpcode 提供更完整的 harness（session/memory/skills/hooks/subagent/plan mode）
- **opencode** 同样是开源 coding agent；Warpcode 的差异点是"教学优先"——所有核心机制自己实现，不依赖 agent 框架

## 支持哪些模型服务商？

任何提供 OpenAI-compatible Chat Completions API 的服务：OpenAI、OpenRouter、DeepSeek、Groq、Moonshot、通义千问、智谱、本地 vLLM/Ollama/LM Studio 等。在 `warpcode.jsonc` 的 `providers` 里声明，内置 provider 写空对象即可，自定义端点提供 `api` + `baseURL`。用 `warpcode config set-key <id>` 配置密钥。详见 [configuration.md](configuration.md)。

## 我的 API Key 会发到哪里？

只发到你所配置的模型 provider 的 `baseURL`。Warpcode 不收集任何遥测数据。密钥存在 `~/.warpcode/auth.json`（0600），shell 子进程不会继承 API Key（环境变量白名单）。详见 [security.md](security.md)。

## 可以离线用吗？

Agent 推理需要模型服务，但你可以：
- 跑本地模型（Ollama/vLLM），完全离线
- 用 `warpcode doctor --skip-network` 跳过网络检查
- 不配置 web search 就没有外网检索

## 会话存在哪里？能删吗？

存在 `<workspace>/.warpcode/sessions/`，每个会话一个 `.jsonl` 日志和 `.meta.json`。直接删除文件即可，或 `warpcode session list` 查看后手动删。

## 怎么让它读我自己的项目指令？

在项目根目录放 `AGENTS.md`，写代码规范、架构说明、测试命令等。也支持 `.warpcode/AGENTS.md`（最高优先级）和 `~/.warpcode/AGENTS.md`（全局偏好）。详见 [configuration.md](configuration.md)。

## 它自动改了我的文件怎么办？

1. 用 **Plan Mode**（`/plan`）让它先出计划再动手
2. 用 `default` 权限模式，每次编辑都要你确认
3. 在 git 仓库里工作，改动可用 `git diff` 审查、`git checkout` 回滚
4. `/clear` 清空当前对话，或用 session 恢复到之前状态

## 怎么禁用联网？

在 `warpcode.jsonc` 里设 `"features": { "webSearch": false }`（默认就是关闭）即可——`web_search` / `web_fetch` 工具不会被注册。

## 怎么在 Windows 上跑？

推荐安装 [Git for Windows](https://git-scm.com)，在 Git Bash 里运行。WSL2 也可以。PowerShell 支持为实验性。详见 [README 平台支持](../README.md#平台支持)。

## 为什么叫 Warpcode？

"Loom" 是织布机——agent harness 把 agent loop、tools、memory、skills、hooks 这些线索"织"在一起。项目前身叫 LoopForge，因 npm 包名冲突改名 Warpcode。

## 为什么代码注释是中文？

这是作者的学习项目，中文注释帮助理解设计意图。代码标识符（变量/函数名）和给模型的 system prompt 是英文。贡献时请保持中文注释风格，详见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 启动报错怎么办？

跑 `warpcode doctor`（或 `npm run dev -- doctor`），它会检查 Node 版本、环境变量、shell、目录权限并给出修复建议。还不行就查 [troubleshooting.md](troubleshooting.md) 或开 issue。
