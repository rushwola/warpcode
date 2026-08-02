# 配置参考

> 最后更新：agent-loom v0.17.0-beta.0

## 配置加载顺序

AgentLoom 按以下优先级查找配置（高优先级覆盖低优先级）：

1. 真实 shell 环境变量
2. `<cwd>/.env`（项目级）
3. `~/.agentloom/.env`（用户全局兜底）

这意味着你可以把 API Key 统一放在 `~/.agentloom/.env`，在每个项目里只放项目特定的配置（如 `AGENT_LOOM_MODEL`）。

## 环境变量

### 必填

| 变量 | 说明 | 示例 |
|------|------|------|
| `AGENT_LOOM_API_KEY` | 模型服务 API Key | `sk-...` |
| `AGENT_LOOM_MODEL` | 模型名 | `gpt-4o`、`deepseek-chat` |
| `AGENT_LOOM_BASE_URL` | OpenAI-compatible endpoint | `https://api.openai.com/v1` |

### 模型与上下文

| 变量 | 默认 | 说明 |
|------|------|------|
| `AGENT_LOOM_PROVIDER` | `openai-compatible` | 协议类型；目前只支持 `openai-compatible` |
| `AGENT_LOOM_CONTEXT_WINDOW` | 按模型自动匹配 | 强制覆盖 context window（token 数） |

### 网络检索（可选）

默认不启用。配置后注册 `web_search` / `web_fetch` 工具：

| 变量 | 说明 |
|------|------|
| `AGENT_LOOM_WEB_SEARCH_PROVIDER` | `tavily`（目前唯一实现）或 `custom` |
| `AGENT_LOOM_WEB_SEARCH_API_KEY` | 搜索服务 API Key |
| `AGENT_LOOM_WEB_SEARCH_BASE_URL` | 覆盖搜索服务端点（代理/自建网关） |

### 功能开关

| 变量 | 设为 `1` 时 |
|------|-------------|
| `AGENT_LOOM_DISABLE_MEMORY` | 不加载 auto-memory，不注册 `write_memory` |
| `AGENT_LOOM_DISABLE_HOOKS` | 不加载 `.agentloom/hooks.json` |
| `AGENT_LOOM_DISABLE_TODO` | 不注入 todo 工具和状态 |
| `AGENT_LOOM_DISABLE_PROJECT_INSTRUCTIONS` | 不加载 AGENTS.md |

### Shell 与平台

| 变量 | 默认 | 说明 |
|------|------|------|
| `AGENT_LOOM_SHELL` | `auto` | `auto` / `bash` / `git-bash` / `wsl` / `powershell` |

### 调试

| 变量 | 设为 `1` 时 |
|------|-------------|
| `AGENT_LOOM_CONTEXT_DEBUG` | 打印上下文裁剪和 token 估算日志 |
| `AGENT_LOOM_DEBUG` | 显示 hook 执行详情等调试输出 |

## `.agentloom/` 目录结构

每个项目工作目录下会创建 `.agentloom/`：

```
.agentloom/
├── sessions/          # JSONL 会话日志 + .meta.json
├── memory/            # auto-memory（按类型分目录）
│   ├── user/
│   ├── feedback/
│   ├── project/
│   └── reference/
├── skills/            # 项目级技能（每个技能一个子目录）
│   └── <name>/SKILL.md
├── hooks.json         # 生命周期 hooks 配置
├── config.json        # 权限策略配置
└── AGENTS.md          # AgentLoom 专属项目指令（最高优先级）
```

全局配置在 `~/.agentloom/`：

```
~/.agentloom/
├── .env               # 全局环境变量兜底
├── AGENTS.md          # 全局项目指令（最低优先级）
└── welcomed           # 首次欢迎标记
```

## AGENTS.md 项目指令

AgentLoom 启动时按优先级链加载项目指令：

1. `~/.agentloom/AGENTS.md`（全局偏好，最低优先级）
2. 父目录级联的 `AGENTS.md`
3. `<workspace>/AGENTS.md`
4. `AGENT_LOOM_EXTRA_INSTRUCTIONS` 指定的额外文件
5. `<workspace>/.agentloom/AGENTS.md`（AgentLoom 专属，最高优先级）

也兼容 `CLAUDE.md` 作为后备。详见 [docs/architecture/](architecture/)。

## 权限配置

在 `.agentloom/config.json` 中配置权限规则：

```json
{
  "permissions": {
    "default": {
      "allow": ["read_file", "list_files"],
      "deny": ["bash:rm -rf *"]
    },
    "acceptEdits": {
      "allow": ["edit_file", "write_file"]
    }
  }
}
```

更多见 [安全说明](security.md)。
