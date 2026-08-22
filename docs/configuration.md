# 配置参考

> 最后更新：warpcode v0.21

v0.21 起，Warpcode 的配置由三部分组成：

| 文件 | 位置 | 进 git？ | 存什么 |
|------|------|:--------:|--------|
| `warpcode.jsonc` | `<project>/.warpcode/`（项目级）或 `~/.warpcode/`（全局级） | ✅ 项目级提交 | 结构化主配置：provider、模型、权限、功能开关 |
| `auth.json` | `~/.warpcode/auth.json`（仅全局，权限 0600） | ❌ 永不提交 | API 密钥 |
| `.env` | `<project>/.env` 或 `~/.warpcode/.env` | ❌ | 密钥兜底 + 临时环境覆盖 |

主配置是 **JSONC**（支持注释和尾逗号），密钥独立存放。这样团队可以把"用哪个模型、开哪些功能"这类约定提交进仓库共享，而个人 API key 只留在本机。

## 快速上手

最快的配置方式是用 CLI：

```bash
# 1. 生成一份最小配置（写入 .warpcode/warpcode.jsonc）
warpcode config init

# 2. 交互式输入 API key（写入 ~/.warpcode/auth.json，权限 0600）
warpcode config set-key openai

# 3. 查看当前生效配置
warpcode config show
```

或在 VS Code 扩展里打开 **Settings** 页：Credentials tab 管理密钥，Project config tab 编辑模型与功能开关。

## 配置加载顺序

最终生效配置按以下优先级合并（高优先级覆盖低优先级）：

```
高 ┃ 1. 进程环境变量 WARPCODE_*        ← CI / 临时调试 / .env 注入
   ┃ 2. 项目级 .warpcode/warpcode.jsonc ← 团队共享（进 git）
   ┃ 3. 全局级 ~/.warpcode/warpcode.jsonc ← 个人偏好（本机）
低 ┃ 4. 内置 provider catalog           ← 兜底
      auth.json (~/.warpcode/auth.json) ← 密钥独立查找，不参与字段合并
```

每一层都可选，缺哪层跳过哪层。至少 catalog 永远存在。

- 项目级回答"**这个项目**用什么配置"，随仓库走。
- 全局级回答"**我这个人**在所有项目里偏好什么"，随人走。
- 项目里没写的字段自动 fallback 到全局，再 fallback 到 catalog。

`.env`（项目 + 全局）在进程启动极早期合并进 `process.env`，它不是独立的一层，而是通过第 1 层（环境变量覆盖）和密钥查找链生效。

## 主配置 warpcode.jsonc

完整示例见仓库根目录的 [warpcode.jsonc.example](../warpcode.jsonc.example)。结构：

```jsonc
{
  "$schema": "https://warpcode.dev/schemas/warpcode.json",

  // 默认模型，"provider/model" 引用语法
  "model": "openai/gpt-4o",

  // Provider 注册表
  "providers": {
    "openai": {},                          // 内置 provider：空对象即用 catalog 默认值
    "deepseek": {                          // 内置 provider 的局部 patch
      "models": {
        "chat": { "id": "deepseek-chat", "limit": { "context": 128000 } }
      }
    },
    "internal": {                          // 自定义 OpenAI-compatible 网关
      "name": "Internal Gateway",
      "api": "openai-compatible",
      "baseURL": "https://llm.internal.example.com/v1",
      "env": ["INTERNAL_LLM_KEY"],         // 从这些环境变量读 key
      "request": {
        "headers": { "X-API-Key": "${env:INTERNAL_LLM_KEY}" }
      }
    },
    "ollama": {}                           // 本地无 key provider
  },

  // Agent 模型绑定：子 agent 可以用不同模型
  "agents": {
    "subagent": { "model": "openai/gpt-4o-mini" }
  },

  // 权限策略
  "permissions": { "defaultMode": "default" },

  // 功能开关
  "features": {
    "memory": true,
    "todo": true,
    "hooks": true,
    "projectInstructions": true,
    "webSearch": false
  },

  // 运行时调优
  "runtime": {
    "shell": "auto",            // auto | bash | git-bash | wsl | powershell
    "contextWindow": null,      // null = 按模型自动；数字强制覆盖
    "contextDebug": false
  }
}
```

### 模型引用 `provider/model`

`model` 和 `agents.*.model` 用 `"provider/model"` 语法，按**第一个 `/`** 切分：

- `"openai/gpt-4o"` → provider `openai`，model `gpt-4o`
- `"openrouter/openai/gpt-5"` → provider `openrouter`，model `openai/gpt-5`（model id 自身含 `/` 合法）

不含 `/` 的引用会在启动时报错。

### Provider 与模型别名

内置 provider（写空对象即可启用 catalog 默认值）：

| id | baseURL | 约定的 key 环境变量 |
|----|---------|---------------------|
| `openai` | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `openrouter` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| `deepseek` | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` |
| `groq` | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` |
| `ollama` | `http://localhost:11434/v1` | （本地无需 key） |

`providers.<id>.models` 的 **key 是模型别名**，`id` 是真正发给 API 的上游模型 ID。多数情况两者相同，可省略 `id`；只有需要重命名时才写：

```jsonc
"internal": {
  "models": {
    "chat": { "id": "internal-chat-v2" }   // 引用用 "internal/chat"，API 收到 "internal-chat-v2"
  }
}
```

模型的 context window 优先级：`runtime.contextWindow`（强制覆盖）→ `models.<id>.limit.context` → provider 默认 → 128K 兜底。

### 自定义 provider

自定义 OpenAI-compatible 端点必须提供 `api` 和 `baseURL`：

```jsonc
"providers": {
  "my-gateway": {
    "api": "openai-compatible",
    "baseURL": "https://example.com/v1",
    "env": ["MY_GATEWAY_KEY"],              // 可选：声明从哪些环境变量读 key
    "request": {
      "headers": { "X-Org": "${env:ORG_ID}" } // 可选：静态 headers/body，支持 ${env:} 插值
    }
  }
}
```

`${env:VAR}` 插值只允许出现在 `request.headers.*` 和 `request.body.*`（旧的 `{env:VAR}` 语法仍向后兼容）；变量缺失替换为空串。所有 provider 都走 OpenAI-compatible 协议（Claude 可经 OpenRouter 使用）。

### 功能开关 features

| 字段 | 默认 | 关闭后 |
|------|:----:|--------|
| `memory` | `true` | 不加载 auto-memory，不注册 `write_memory` |
| `todo` | `true` | 不注入 todo 工具和状态 |
| `hooks` | `true` | 不加载 `.warpcode/hooks.json` |
| `projectInstructions` | `true` | 不加载 AGENTS.md |
| `webSearch` | `false` | 不注册 `web_search` / `web_fetch` |
| `lsp` | `true` | 不启动任何 language server，不注册 `lsp` 工具、不注入诊断 |
| `projectIndex`（v1.2） | `true` | 不构建文件索引，不注册 `find_file`（热生效） |
| `projectOverview`（v1.2） | `true` | 不注入项目全貌静态段，不注册 `project_overview`（热生效） |
| `lspDiagnostics`（v1.2） | `true` | 不注册 `lsp_diagnostics` 工具、不注入每轮 `<workspace_diagnostics>` 段；**不影响** v1.1 编辑后诊断（由 `lsp` 开关控制）（热生效） |
| `references`（v1.2.2） | `false` | 不挂载 reference（关闭后写工具无 reference 可拒），但 `~/.warpcode/repos/` 缓存保留（重开复用） |

> v1.2 三个开关（`projectIndex` / `projectOverview` / `lspDiagnostics`）在 VSCode 设置页或配置文件修改后**即时热生效**：host 调 `ProjectNavigationService.reloadFromConfig()` 按新开关启停索引轮询 / 注册注销工具 / 重建静态段，无需重建 runtime、无需重启扩展。另外三个仍按 v1.1.1 惯例"下一条消息生效"。

### 运行时 runtime

| 字段 | 默认 | 说明 |
|------|------|------|
| `shell` | `"auto"` | 强制 shell：`auto` / `bash` / `git-bash` / `wsl` / `powershell` |
| `contextWindow` | `null` | 强制覆盖 context window（token），`null` 按模型自动匹配 |
| `contextDebug` | `false` | 打印上下文裁剪和 token 估算日志 |

### 权限 permissions

权限策略从旧的 `.warpcode/config.json` 迁入了 `warpcode.jsonc` 的 `permissions` 段：

```jsonc
"permissions": {
  "defaultMode": "default",
  "modes": {
    "default": {
      "rules": [
        { "tool": "bash", "behavior": "confirm", "pattern": "rm *" }
      ]
    }
  }
}
```

项目级 `permissions` 整体替换全局级（安全策略不做局部深合并）。五种权限模式不变：`default` / `acceptEdits` / `plan` / `bypassPermissions` / `dontAsk`。详见 [安全说明](security.md)。

### 网络检索 webSearch（可选）

默认关闭。`features.webSearch` 为 `true` 时生效，注册 `web_search` / `web_fetch` 工具：

```jsonc
"webSearch": {
  "provider": "tavily",
  "credentialRef": "tavily"    // 引用 auth.json 里的凭证 id；省略则默认用 provider 名
}
```

搜索服务的 key 经 auth.json 或环境变量（如 `TAVILY_API_KEY`）提供，不写在 jsonc 里。

### Language servers（LSP，v1.1）

`features.lsp`（默认 `true`，可用 `WARPCODE_DISABLE_LSP=1` 环境变量强制关闭）开启后，Warpcode 会在编辑/查询代码时按需启动 language server，给 agent 提供语义能力：`hover`、`definition`、`references`、`implementation`、`documentSymbol`、`workspaceSymbol`、`incomingCalls`、`outgoingCalls` 八个只读操作（聚合为一个 `lsp` 工具），以及在 `edit_file`/`write_file` 落盘后自动注入 `<diagnostics>` 诊断块（push/pull 双通道）。

内置 catalog 覆盖 24 种语言（TypeScript、Go、Python、Rust、C/C++、Lua、Zig、Ruby、Elixir、Swift、Svelte、Vue、Bash、YAML、ESLint、Oxlint、Biome、Deno、Astro、Prisma、Terraform、Dockerfile、PHP、Dart）。server **懒启动**——只在打开它负责的文件时才 spawn，按 `(项目根, serverId)` 缓存；找不到可执行文件时给出 installHint，不会反复重试。

`lsp.servers` 按 id 对内置 server 做 partial patch，或声明自定义 server：

```jsonc
"lsp": {
  "servers": {
    // 禁用某个内置 server（取消勾选即写 enabled:false）
    "bash": { "enabled": false },
    // 覆盖内置 server 的启动命令/扩展名/环境/初始化选项
    "typescript": {
      "command": "npx",
      "args": ["-y", "typescript-language-server", "--stdio", "--tsserver-path", "./node_modules/.bin/tsserver"],
      "env": { "TSS_LOG": "-" }
    },
    // 自定义 server：必须给 command 和非空 extensions；root 回退到工作区根
    "my-lang": {
      "command": "my-lsp",
      "args": ["--stdio"],
      "extensions": [".ml"],
      "env": { "MY_LSP_HOME": "${env:HOME}/.my-lsp" },
      "initialization": { "preferences": { "quoteStyle": "double" } }
    }
  }
}
```

字段说明：

| 字段 | 说明 |
|------|------|
| `enabled` | 默认 `true`；内置 server 设为 `false` 即从路由表移除（设置页显示为未勾选） |
| `command` / `args` | 覆盖 spawn 命令；自定义 server 必填 `command`，内置 server 省略时用 catalog 默认 |
| `extensions` | 该 server 负责的扩展名（含点，如 `.ts`）；自定义 server 必填，内置 server 省略时用 catalog 默认 |
| `env` | 叠加在内核白名单基线之上的环境变量；支持 `${env:VAR}` 插值 |
| `initialization` | initialize 请求的 `initializationOptions`（同时用于响应 `workspace/configuration`），递归做 `${env:VAR}` 插值 |

VSCode 设置页的 **Project config → Language servers** 提供勾选内置 server、查看 installHint、添加自定义 server 的表单；更复杂的配置用 **Advanced (JSONC)** 直接编辑。LSP server 的命令在工作区根执行、经 ShellProvider 进程树终止，其返回的诊断/悬停内容视为不可信数据处理。

### MCP servers（可选）

`mcp.servers` 注册 [Model Context Protocol](https://modelcontextprotocol.io) server，agent 自动获得它们暴露的工具与资源。完整说明见 [MCP 文档](mcp.md)。

```jsonc
"mcp": {
  "runtime": { "deferThreshold": 4000, "deferToolCountCap": 25 },
  "servers": {
    "fs": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/repo"],
      "env": { "FOO": "${env:FOO}" }
    },
    "linear": {
      "url": "https://mcp.linear.app/mcp",
      "oauth": {}
    }
  }
}
```

- `transport` 可省略：有 `command` 即推断为 stdio，有 `url` 即推断为 http（与 `.mcp.json` 一致，条目可原样互相粘贴）。需要时也可显式写 `"transport": "stdio"|"http"`。
- stdio：`command` + `args`（不经 shell 直接 spawn），可选 `env`（只透传声明项 + 最小基线）。
- http：`url`（Streamable HTTP），可选 `headers`（静态认证，支持 `${env:VAR}`）或 `oauth: {}`（OAuth 2.1 PKCE，浏览器授权，token 存 auth.json）。
- `enabled: false` 保留配置但不连接。
- 项目级 server（项目 `warpcode.jsonc` 或 `.mcp.json`）首次连接需信任审批；全局配置和 `.mcp.json` 合并规则见 [MCP 信任模型](mcp.md#信任模型为什么第一次要审批)。
- MCP 工具默认延迟加载（经 `tool_search` 按需取 schema），`runtime` 两个阈值控制自适应行为。

### References（v1.2.2 跨项目挂载）

> 让 agent 在**当前 workspace** 里能透明访问外部目录（本地路径或 git 仓库）。**reference 是只读的**：任何 PermissionMode（包括 `bypassPermissions`）都不能放行写操作。详细使用场景与安全说明见 [references.md](usage/references.md)。

`features.references` 开关为 `true` 时注册 reference 挂载机制。`references` 数组段每条：

| 字段 | 必填 | 含义 |
|---|---|---|
| `name` | ✓ | kebab-case 标识，在 `@<name>/...` 路径语法里使用 |
| `type` | ✓ | `"local"` / `"git"` |
| `path` | local | 绝对路径或相对 workspace 根的路径 |
| `url` | git | HTTPS / SSH / `github:owner/repo` / `owner/repo` 四种格式 |
| `branch` | git | 缺省 `"main"` |
| `description` | ✗ | 决定是否注入 `<available_references>` 段；缺失 = 不注入但不拒权限 |
| `hidden` | ✗ | 预留，本期不参与过滤 |

最小示例：

```jsonc
{
  "features": { "references": true },
  "references": [
    {
      "name": "sdk",
      "type": "local",
      "path": "../shared-sdk",
      "description": "内部 SDK"
    },
    {
      "name": "design-system",
      "type": "git",
      "url": "https://github.com/org/design-system.git",
      "description": "前端设计系统"
    }
  ]
}
```

合并语义：按 `name` 字段级 patch（与 `lsp.servers` 同形态），项目级覆盖全局级。

### 校验原则

- **严格拒绝未知字段**：任何层级出现 schema 未定义的字段都会报错（例如把 `memory` 拼成 `memroy` 会报 `unknown field "memroy" at features`）。安全相关配置静默忽略拼写错误比启动失败更危险。
- **类型错误**指出字段路径（如 `providers.internal.baseURL: expected string`）。
- **JSONC 语法错误**带行列号。
- `$schema` 是唯一允许的元字段，加载时忽略。

## 密钥 auth.json

路径固定 `~/.warpcode/auth.json`，权限强制 `0600`（`rw-------`），纯 JSON（不支持注释）：

```json
{
  "version": 1,
  "credentials": {
    "openai": { "type": "api_key", "key": "sk-..." },
    "tavily": { "type": "api_key", "key": "tvly-..." }
  }
}
```

只有全局一份（密钥随用户身份走，不随项目走）。推荐用 `warpcode config set-key <id>` 或 VSCode 设置页写入（会自动 chmod 0600），不要手编。若文件权限比 0600 宽松，Warpcode 会拒绝读取并警告。

### 密钥查找链

解析某个 provider 的密钥时，按顺序查找，第一个命中即返回：

1. **环境变量**（按顺序查第一个非空值）：
   - 该 provider `env` 数组里声明的变量；若未声明则用 catalog 约定变量（如 openai → `OPENAI_API_KEY`）；
   - 统一兜底 `WARPCODE_API_KEY_<大写 ID>`（如 `WARPCODE_API_KEY_OPENROUTER`）。
2. **`auth.json.credentials[<id>]`**。
3. 都没有 → 该 provider 标记为 `missing-credential`。

> 旧的无来源 `WARPCODE_API_KEY`（不带 provider id）在 v0.21 **不再读取**——密钥必须明确归属到某个 provider id。

### 缺失凭证的惰性失败

启动时不要求所有 provider 都有 key：缺凭证的 provider 不实例化，只在启动日志打印一行 info。只有当最终要用的 `model` 解析到一个缺凭证的 provider 时才报错：

```
No credential for provider "openai". Set it via `warpcode config set-key openai`,
the VSCode settings page, or the OPENAI_API_KEY environment variable.
```

Ollama 等本地无 key provider 不需要任何凭证。

## 环境变量覆盖

`.env`（项目 + 全局）在 v0.21 只承担两个角色：**密钥兜底**和**环境级标量覆盖**（CI / 容器 / 临时调试）。完整列表见 [.env.example](../.env.example)。

| 环境变量 | 覆盖的配置字段 | 说明 |
|---------|--------------|------|
| `WARPCODE_MODEL` | `model` | 临时切模型（如 CI 跑小模型） |
| `WARPCODE_API_KEY_<ID>` | 密钥 | 按 provider id 提供 key |
| `WARPCODE_DISABLE_MEMORY=1` | `features.memory=false` | |
| `WARPCODE_DISABLE_TODO=1` | `features.todo=false` | |
| `WARPCODE_DISABLE_HOOKS=1` | `features.hooks=false` | |
| `WARPCODE_DISABLE_PROJECT_INSTRUCTIONS=1` | `features.projectInstructions=false` | |
| `WARPCODE_DISABLE_PROJECT_INDEX=1` | `features.projectIndex=false` | |
| `WARPCODE_DISABLE_PROJECT_OVERVIEW=1` | `features.projectOverview=false` | |
| `WARPCODE_DISABLE_LSP_DIAGNOSTICS=1` | `features.lspDiagnostics=false` | |
| `WARPCODE_CONTEXT_WINDOW=n` | `runtime.contextWindow=n` | |
| `WARPCODE_SHELL=x` | `runtime.shell=x` | |
| `WARPCODE_CONTEXT_DEBUG=1` | `runtime.contextDebug=true` | |

这些环境变量是新设计的一部分（临时/CI 覆盖），不是对旧 `WARPCODE_API_KEY` 三件套的兼容。`.env` 永远不会覆盖已经存在的 shell 环境变量。

## CLI 配置命令

```bash
warpcode config init [--global] [--force]   # 生成最小 warpcode.jsonc 模板（默认项目级）
warpcode config show                         # 打印当前生效配置（密钥打码）
warpcode config set-key <id>                 # 交互式输入 key，写入 auth.json
warpcode config unset-key <id>               # 从 auth.json 删除
```

所有命令都通过 runtime facade 操作，和 VSCode 设置页用的是同一套逻辑。

## `.warpcode/` 目录结构

```
.warpcode/
├── warpcode.jsonc     # 项目主配置（团队共享，可提交，无密钥）
├── sessions/          # JSONL 会话日志 + .meta.json
├── memory/            # auto-memory（按类型分目录）
├── skills/            # 项目级技能包
├── hooks.json         # 生命周期 hooks 配置（独立信任边界，不并入主配置）
├── local/             # 本机状态（已 gitignore，不提交）
│   ├── mcp-trust.json # MCP server 指纹信任记录
│   └── mcp-state.json # MCP server 本机禁用/denied 状态
├── tmp/               # MCP resource 二进制等临时落盘
└── AGENTS.md          # Warpcode 专属项目指令（最高优先级）
```

全局 `~/.warpcode/`：

```
~/.warpcode/
├── auth.json          # 🆕 密钥存储（0600，永不提交）
├── warpcode.jsonc     # 全局用户配置（可选，个人偏好）
├── .env               # 全局环境兜底
├── AGENTS.md          # 全局项目指令（最低优先级）
└── welcomed           # 首次欢迎标记
```

> 旧的 `.warpcode/config.json`（仅存 permissions）在 v0.21 起不再读取，可以删除；其中的权限规则需手写进 `warpcode.jsonc` 的 `permissions` 段。

## AGENTS.md 项目指令

Warpcode 启动时按优先级链加载项目指令：

1. `~/.warpcode/AGENTS.md`（全局偏好，最低优先级）
2. 父目录级联的 `AGENTS.md`
3. `<workspace>/AGENTS.md`
4. `WARPCODE_EXTRA_INSTRUCTIONS` 指定的额外文件
5. `<workspace>/.warpcode/AGENTS.md`（Warpcode 专属，最高优先级）

也兼容 `CLAUDE.md` 作为后备。AGENTS.md 是长文本指令，不并入结构化配置。详见 [docs/architecture/](architecture/)。
