# 安全说明

> 最后更新：warpcode v1.0

Warpcode 会执行 shell 命令、读写文件、访问网络。理解它的安全模型能帮你决定在什么场景下使用它。

## 权限模型

Warpcode 的所有工具调用都经过 `PermissionGate`：

1. **风险分级**：bash 命令经分类器归入 `read_only` / `test_or_build` / `workspace_write` / `network_or_external` / `dangerous` 五个等级
2. **硬拒绝**：`dangerous` 命令（`rm -rf /`、`sudo`、`dd`、`mkfs` 等）直接拒绝，`bypassPermissions` 模式也不例外
3. **确认流程**：非只读操作默认需要用户确认；文件编辑显示 diff 预览
4. **权限模式**：见 [usage.md](usage.md#权限模式)，可用 `/mode` 切换

## Secret 保护

- shell 子进程只继承**环境变量白名单**（PATH/HOME/LANG 等），`WARPCODE_API_KEY_*`、`auth.json` 里的密钥、web search key 等 secret 不会传给子进程
- 命令输出在回灌给模型前经 secret 脱敏（匹配 key 模式）
- 密钥独立存放在 `~/.warpcode/auth.json`（权限 0600）；`warpcode.jsonc` schema 不提供任何明文字段，因此项目配置可以不加思索地 `git add`
- `.env` 不会被 git 跟踪，也不会被打进 npm 包（`files` 白名单）

## 网络

- 网络检索是**可选能力**，`warpcode.jsonc` 里 `features.webSearch` 为 `false`（默认）时不注册 `web_search` / `web_fetch` 工具
- `web_fetch` 抓回的内容被视为**不可信数据**：转文本、Unicode 净化、截断、边界包裹，不直接当作指令执行
- 不自动跟随跨站重定向

## 文件系统边界

- 文件工具只能访问 workspace root 内的路径，`../` 穿越和绝对路径逃逸被拒绝
- session、memory、skills 都写在 `.warpcode/` 下
- 建议把 `.warpcode/` 加入 `.gitignore`（默认已加）

## AGENTS.md / Skills / Hooks 的信任边界

- **AGENTS.md** 是项目指令，会被注入 system prompt——只在你信任的项目里启用，不要随便 `cd` 到不可信仓库
- **项目 Skills**（`.warpcode/skills/`）可注入提示词，但脚本执行仍走 bash 工具 + 权限确认
- **Hooks**（`.warpcode/hooks.json`）能在生命周期点执行命令——加载时需要信任确认。不要在不信任的项目里批准 hook

## MCP 的信任与副作用边界

[Model Context Protocol](mcp.md) 让外部 server 提供工具，攻击面更大，因此有专门护栏：

- **项目级 server 首次连接需审批**：`.mcp.json` 进 git，恶意仓库可声明 stdio server 执行任意命令。项目级 server 启动是 `untrusted`，必须经你信任后才连接；信任基于指纹（stdio = command+args，http = url），command/args/url 变化会重新审批。全局配置的 server 视为你自有、直接连接。
- **破坏性工具硬地板**：标注 `destructiveHint` 的 MCP 工具始终强制确认，即使用户配了 allow 规则或处于 `bypassPermissions`（YOLO）模式也不静默放行；`dontAsk` 下直接拒绝。
- **`acceptEdits` 不放行 MCP**：该模式只自动批准 `edit_file`/`write_file`，任何 `mcp__*` 工具仍按其注解确认或拒绝。
- **结果是不可信数据**：MCP tool/resource 内容经递归 Unicode 清洗 + secret 脱敏 + 边界包裹后才进入模型上下文；stdio server 的 stderr 只进审计日志，不回灌模型。
- **子 agent 隔离**：只读子 agent 的工具白名单不含任何 `mcp__*` 与 `tool_search`，子 agent 不能触发外部副作用。
- **最小进程环境**：stdio server 不经 shell（`shell:false`）启动，只透传你在配置里声明的 `env` + PATH/HOME 等基线变量；OAuth token 等密钥存 auth.json（0600），不进可提交配置，VSCode 面板展示的 server 视图也剔除了 env/headers。

## 已知限制

- **v0.17 没有 OS 级沙箱**：bash 命令直接在你的真实 shell 里跑，没有容器/虚拟机隔离。不要在生产服务器上用 `bypassPermissions` 跑不可信代码
- PowerShell 支持为实验性
- Web 内容不做恶意脚本过滤（它被当数据，不当代码执行，但仍需留意 prompt injection）
- 没有审计日志签名；session 日志是明文 JSONL

## 报告安全漏洞

如果发现安全问题，请**不要**在公开 GitHub issue 披露。发送邮件到维护者（仓库 profile 中可找到联系方式），我们会尽快回应并协调修复。
