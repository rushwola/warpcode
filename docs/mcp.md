# MCP（Model Context Protocol）

Warpcode v1.0 内置了 [Model Context Protocol](https://modelcontextprotocol.io) client。配置一个 MCP server 后，它暴露的 tools / resources 会自动加入 agent 的能力集——不需要在内核里写代码、不需要发版。

- **Tools**：server 暴露的动作，投影成普通工具，走现有的 ToolExecutor → PermissionGate → 事件 → 审计日志 → AbortSignal 主干。
- **Resources**：server 暴露的可读资源，通过 `mcp_list_resources` / `mcp_read_resource` 元工具访问；二进制内容落盘到 `.warpcode/tmp/`，不把 base64 灌进上下文。
- **OAuth 2.1 PKCE**：远程 HTTP server 需要授权时，自动打开浏览器走授权码流程，token 存进 `~/.warpcode/auth.json`（0600）。
- **Elicitation**：server 反向请求参数时，在输入区上方内联弹出表单让你填写。

---

## 配置 server

有两个位置可以声明 MCP server，二者会合并：

1. **`.mcp.json`**（项目根，只读）：MCP 生态事实标准格式，与 VS Code / Cursor / Zed / Claude Code 共享。Warpcode **只读不写**这个文件。
2. **`.warpcode/warpcode.jsonc`** 的 `mcp.servers` 段：Warpcode 自己的结构化配置，可提交、无密钥。

两者的 **server 条目形状一致**：有 `command` 即 stdio、有 `url` 即 http（`transport` 字段都可省略），条目可以原样互相粘贴。区别只在顶层 wrapper（`.mcp.json` 用 `mcpServers`，warpcode.jsonc 用 `mcp.servers`）和 warpcode.jsonc 额外支持的 `oauth`/`enabled`/`mcp.runtime`。

合并优先级（高 → 低）：项目 `warpcode.jsonc` > 全局 `~/.warpcode/warpcode.jsonc` > 项目 `.mcp.json`。同名 server 高层覆盖低层。

### stdio（本地子进程）

`warpcode.jsonc`：

```jsonc
{
  "mcp": {
    "servers": {
      "fs": {
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/repo"],
        "env": { "FOO": "${env:FOO}" }
      }
    }
  }
}
```

等价的 `.mcp.json`（生态标准格式）：

```json
{
  "mcpServers": {
    "fs": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/repo"],
      "env": { "FOO": "${env:FOO}" }
    }
  }
}
```

> 插值：统一使用 `${env:VAR}`（MCP env/headers 与 provider headers/body 都一样；`.mcp.json` 生态标准也是这个写法）。缺失变量展开为空串并告警。旧的 `{env:VAR}` 仍向后兼容。
>
> stdio server **不经 shell 包装**直接 spawn（`shell:false`），只透传你声明的 `env` + 最小基线（PATH/HOME/...），不继承整个进程环境。

### HTTP（Streamable HTTP，可选 OAuth）

```jsonc
{
  "mcp": {
    "servers": {
      "linear": {
        "url": "https://mcp.linear.app/mcp",
        "oauth": {}
      },
      "internal": {
        "url": "https://mcp.internal.example.com/mcp",
        "headers": { "Authorization": "Bearer ${env:INTERNAL_MCP_TOKEN}" }
      }
    }
  }
}
```

- 配了 `oauth: {}`：首次使用时自动打开浏览器走 OAuth 2.1 PKCE 授权；token 存进 auth.json，过期自动刷新，刷新失败回到 needs-auth 状态。
- 配了 `headers`：每次连接固定带这些头（适合静态 token）。
- `oauth.clientId`：跳过 RFC 7591 动态注册，用已注册的 client id。

### 暂时禁用

`enabled: false` 保留配置但不连接：

```jsonc
"fs": { "command": "npx", "args": ["..."], "enabled": false }
```

---

## 信任模型（为什么第一次要审批）

威胁模型：`.mcp.json` 进 git，一个恶意仓库可以声明一个 stdio server 在你机器上执行任意命令。因此：

- **全局配置**（`~/.warpcode/warpcode.jsonc`）里声明的 server 视为你自己信任的，直接连接。
- **项目级配置**（项目 `warpcode.jsonc` + `.mcp.json`）里的 server 首次启动**不自动连接**，状态是 `untrusted`。VSCode 会在聊天区顶部显示非抢焦的信任卡片，三个选项：
  - **Trust & Connect**：计算指纹并写入 `.warpcode/local/mcp-trust.json`，以后直达连接。
  - **This Session**：只在本次会话信任，不落盘。
  - **Deny**：拒绝并记住（写入 `.warpcode/local/mcp-state.json`，reason=`denied`），不再提示。

**指纹**：stdio = `sha256(transport + command + "\0" + args)`；http = `sha256(transport + url)`。`env` / `headers` 不计入指纹（它们常含轮换的密钥）。command/args/url 变化 → 指纹不匹配 → 重新审批。

`.warpcode/local/` 整个目录在 `.gitignore` 里，信任决定和临时禁用状态都是本机的，不会提交。

---

## Deferred tools 与 `tool_search`（注意力保护）

MCP 生态里一个 server 可能暴露几十个工具。把所有 schema 全量塞进每轮请求会导致上下文爆炸和注意力稀释。Warpcode 的做法：

- 所有 MCP 工具默认 **deferred**：首轮只给模型一个"名字 + 一句话描述"的清单，不给完整参数 schema。
- 模型想用某个工具时，先调用常驻的内置 `tool_search`（传关键词，或 `select:<工具全名>` 精确加载）。命中后该工具的完整 schema 下一轮出现，然后才能真正调用。
- 标注了 `_meta["warpcode/alwaysLoad"]: true`（或 `anthropic/alwaysLoad`）的工具豁免，始终导出。
- **自适应阈值**：当 MCP schema 总量 < `deferThreshold`（默认 4000 token）且全量实体化后工具总数 ≤ `deferToolCountCap`（默认 25）时，自动全量导出，不启用延迟——小项目零开销。两个维度都可设 `-1` 关闭，`deferThreshold: 0` 强制全部延迟。

```jsonc
"mcp": {
  "runtime": {
    "deferThreshold": 4000,      // MCP schema token 上限；-1 不看 token；0 强制全 defer
    "deferToolCountCap": 25      // 实体化后工具总数上限（含内置）；-1 不看数量
  },
  "servers": { ... }
}
```

已加载集合挂在**会话级**：新会话清空（但 server 不重连）；会话内触发上下文裁剪时，已加载工具不受影响——每轮裁剪后会重新注入，和 todo 状态同构。

---

## 在 VSCode 里管理

聊天标题栏点 **🔌 MCP** 打开管理面板：

- 查看每个 server 的 transport 图标、状态徽标（connected / connecting / untrusted / needs-auth / failed / denied / disabled）、工具数、错误信息。
- 按状态操作：Connect / Disconnect / Enable / Disable / Reconnect / Remove，展开查看工具清单与 destructive 标记。
- **+ Add** 填表新增 server（stdio 填 command/args/env，http 填 url + OAuth 勾选），写入项目 `warpcode.jsonc`。
- needs-auth 的 server 点 **Authenticate** 触发浏览器授权。
- untrusted 的 server 也可直接在聊天区顶部的信任卡片上审批。

server 发起 elicitation（反向要参数）时，输入区上方内联出现表单，按字段类型（文本/数字/布尔/枚举/JSON）填写后提交。

---

## CLI（无头）

`warpcode mcp` 提供无头管理（CLI/TUI 不再主动维护，这里只做脚本化管理和调试）：

```bash
warpcode mcp list                              # 列出所有 server 与状态
warpcode mcp tools [id] [--json]               # 查看工具（不指定 id 看全部）
warpcode mcp resources [id] [--json]           # 查看资源
warpcode mcp add fs --stdio npx -y @modelcontextprotocol/server-filesystem /repo
warpcode mcp add linear --url https://mcp.linear.app/mcp
warpcode mcp remove fs
warpcode mcp enable fs
warpcode mcp disable fs
warpcode mcp trust fs                          # 信任并写入指纹
warpcode mcp untrust fs
warpcode mcp auth linear                       # 触发 OAuth 授权（本地 loopback 回调）
warpcode mcp call fs read_file --input-json '{"path":"/repo/README.md"}'
```

所有子命令支持 `--cwd <dir>` 指定工作区；`add`/`remove` 支持 `--global` 操作全局配置。

---

## 安全要点

- 工具投影为普通 `ToolDefinition`，destructiveHint 的 MCP 工具**始终确认**（即使在 bypassPermissions 模式下也不放开）；`acceptEdits` 模式只自动放行 `edit_file`/`write_file`，不放行任何 `mcp__*`。
- MCP 工具结果是**不可信外部数据**：递归 Unicode 清洗（去零宽/方向控制）、secret 脱敏，并用边界标记包裹后才进入模型上下文。stdio server 的 stderr 只进诊断/审计日志，**不回灌模型**。
- OAuth token、静态 header 等密钥只存 auth.json（0600）或经 `${env:VAR}` 引用，绝不进可提交的配置；VSCode 面板展示的 server 视图已剔除 env/headers。
- MCP stdio 子进程随会话中断收到取消通知，关闭走 SIGTERM → 2s → SIGKILL 整棵进程树。
- MCP 工具**不暴露给子 agent**（子 agent 是只读并行探索，工具白名单天然不含 `mcp__*` 和 `tool_search`）。

---

## 故障排查

| 现象 | 排查 |
|------|------|
| server 一直 `untrusted` | 项目级 server 需先审批：VSCode 点信任卡片，或 `warpcode mcp trust <id>`。 |
| server 一直 `needs-auth` | 点 Authenticate / `warpcode mcp auth <id>` 走一遍浏览器授权；检查 auth.json 是否可写。 |
| server `failed` | stdio 检查 command 是否在 PATH、args 是否正确；面板/`warpcode mcp list` 看错误信息。 |
| 模型不调用某个 MCP 工具 | 工具默认 deferred，模型需先 `tool_search`；或给该工具在 server 端标 `alwaysLoad`。检查它是否出现在延迟清单里。 |
| 改了 command/args 后要重新审批 | 指纹变化是预期行为（防仓库偷偷换命令）；重新 trust 即可。 |
| `.mcp.json` 改了不生效 | Warpcode 只读 `.mcp.json`，确认是合法 JSON 且在 `mcpServers` 下；重启会话重新加载。 |
| 想临时关掉某个 server | `enabled: false` 或面板 Disable，不删配置。 |
