# 使用手册

> 最后更新：warpcode v0.17.0-beta.1

## 安装与启动

### 全局安装（推荐普通用户）

```bash
npm install -g warpcode@beta
```

安装后任何目录下都能直接用 `warpcode` 命令：

```bash
warpcode                          # 默认 TUI 模式，在当前目录工作
warpcode --cwd /path/to/project   # 指定工作目录
warpcode --name "重构 auth"        # 给会话命名
warpcode cli                      # 传统 CLI 行模式（非 TUI）
```

第一次使用前需要配置 API key，见 [quickstart.md](quickstart.md)。配置好后跑 `warpcode doctor` 自检。

### 从源码运行（开发者）

```bash
git clone https://github.com/rushwola/agent-loom.git
cd agent-loom
npm install
npm run dev                       # 默认 TUI 模式
npm run dev -- cli                # CLI 模式
npm run dev -- --cwd /path/to    # 指定目录
npm run dev -- --name "重构 auth" # 给会话命名
```

## TUI 快捷键

| 按键 | 作用 |
|------|------|
| `Enter` | 发送消息 |
| `Shift+Enter` | 换行 |
| `Shift+Tab` | 循环切换权限模式 |
| `Ctrl+C` | 中断当前生成 / 退出（连按两次） |
| 鼠标滚轮 | 滚动消息历史 |

批准工具调用时，TUI 底部显示 `[A] Approve [D] Reject` 等提示，按对应键即可。

## 斜杠命令

| 命令 | 作用 |
|------|------|
| `/help` | 显示帮助 |
| `/exit` | 退出会话 |
| `/clear` | 清空当前对话历史（不删 session 文件） |
| `/plan [text]` | 进入 Plan Mode；带 text 则进入后立即发送该任务 |
| `/normal` | 回到 default 权限模式 |
| `/mode <name>` | 切换到 `default` / `acceptEdits` / `plan` / `bypassPermissions` / `dontAsk` |
| `/skill list` | 列出所有可用技能 |
| `/skill <name>` | 加载指定技能 |
| `/skill unload` | 卸载当前技能 |

## 权限模式

| 模式 | 说明 |
|------|------|
| `default` | 每个写操作（文件编辑、bash、网络）都要求确认 |
| `acceptEdits` | 文件编辑自动批准；bash 和网络命令仍确认 |
| `plan` | 只读模式：只能读/搜索，不能改文件或执行写命令。用 `exit_plan_mode` 工具提交计划 |
| `bypassPermissions` | 所有操作自动放行——**仅在隔离环境/可信代码上使用** |
| `dontAsk` | 非交互模式：需要确认的操作自动拒绝（适合脚本/CI） |

## Plan Mode

当你想让 agent 先规划再动手时：

1. 输入 `/plan 帮我重构整个 auth 模块`（或先 `/plan` 再描述任务）
2. Agent 只用只读工具探索代码，用 Todo 列出分步计划
3. Agent 调用 `exit_plan_mode` 提交计划
4. 你审阅计划，按 `A` 批准或 `D` 拒绝
5. 批准后自动回到之前的权限模式，开始执行

## 会话管理

```bash
# 列出所有会话
warpcode session list

# 恢复某个会话
warpcode session resume <session-id>

# 只读回放会话（不改写日志）
warpcode session replay <session-id>
```

会话存在 `<workspace>/.warpcode/sessions/`，每个会话一个 `.jsonl` 日志加一个 `.meta.json`。

## 诊断

```bash
warpcode doctor                # 检查环境、配置、shell、网络
warpcode doctor --json         # 结构化输出（反馈 bug 时贴上）
warpcode doctor --skip-network # 跳过网络检查（离线环境）
```
