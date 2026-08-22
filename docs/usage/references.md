# References 跨项目（v1.2.2）

> 让 agent 在**当前 workspace** 里能透明访问 workspace 外的 reference 目录（本地路径或 git 仓库），用于查内部 SDK、共享 API 规范等场景。reference 是**只读**的：任何 PermissionMode（包括 `bypassPermissions`）都不能放行写操作。

## 为什么用

- 项目依赖一个不在仓库内的内部 SDK，需要在 agent 探索时跳进 SDK 源码看定义。
- 项目有一组共享的 API 规范文档放在 monorepo 其他仓，agent 需要参考。
- 项目有一个 monorepo 父目录（多仓共享），agent 想跨仓搜符号。

简单说：reference 让 agent 像在本地一样搜 workspace 外的目录，但**不能**误改。

## 三种使用方式

### 1. 本地路径

```jsonc
{
  "features": { "references": true },
  "references": [
    {
      "name": "sdk",
      "type": "local",
      "path": "../shared-sdk",
      "description": "内部 SDK 源码（只读）"
    }
  ]
}
```

`path` 可以是绝对路径或相对 workspace 根的路径。**不做**自动发现（不扫 `../sibling-repo` 这种"看起来像 SDK"的邻居目录）——reference 必须显式声明。

### 2. Git URL

```jsonc
{
  "features": { "references": true },
  "references": [
    {
      "name": "design-system",
      "type": "git",
      "url": "https://github.com/org/design-system.git",
      "branch": "main",
      "description": "前端设计系统组件库"
    }
  ]
}
```

`url` 支持四种格式：
- 完整 HTTPS / SSH URL
- `github:owner/repo`（默认 github.com）
- `owner/repo`（默认 github.com）

首次启动时按 branch `git clone --depth 1` 到 `~/.warpcode/repos/<host>/<path>[@<branch>]`，后续 5 分钟定时 `git fetch + reset --hard origin/<branch>`。

### 3. 私有 git 仓（SSH / token）

warpcode **不**写凭据到 auth.json。私有 reference 走：
- SSH：`~/.ssh/id_rsa`、`~/.ssh/config`、`ssh-agent` 即可
- HTTPS + token：`~/.gitconfig` 的 `[credential]` 段，或环境变量 `GIT_TOKEN` / `GH_TOKEN`

git clone 失败 → reference 标 `unavailable` 状态，permission 白名单无该目录，写工具 deny，读工具走原 workspace 路径（防御深度）。**不会**因为一个 reference 网络失败阻塞启动。

## @-路径语法

工具的 `path` 字段支持 `@<ref>/<path>` 前缀：

```ts
read_file("@sdk/src/auth.ts")               // reference
read_file("@design-system/src/Button.tsx")  // git reference
grep({ pattern: "login", scope: "all" })    // workspace + 所有 reference
```

前缀**必填**，避免与 workspace 路径冲突。若 `<ref>` 不在已挂载列表 → 立刻报错（让 agent 知道拼错了，不会 fallback 到 workspace）。

## 只读硬约束

reference 目录**不可写**——任何 PermissionMode（包括 `bypassPermissions`）都不能把它降级为 allow。这是 reference 的硬安全边界，与 `dangerous` bash 同级：

```ts
edit_file("@sdk/src/auth.ts", newContent)  // → deny
write_file("@sdk/src/auth.ts", newContent) // → deny
bash "echo x > ~/.warpcode/repos/sdk/foo"  // → deny (dangerous)
```

写工具即使绕过 PermissionGate，工具层 prepare 阶段还会再做一次 reference 检查（**双保险**）。读类工具（`read_file` / `grep` / `find_file` 等）正常 allow。

## find_file 与 LSP

reference 路径在 `find_file` 里**带前缀返回**——模型可以直接把结果路径喂给 `read_file`：

```
> find_file "auth.ts"
@sdk/src/auth.ts              ← 来自 reference
src/auth/login.ts              ← 来自 workspace
```

`list_files` / `glob` / `grep` 跨 reference：三个工具都支持 `scope` 字段，三种取值：

- 缺省或 `"workspace"`：只搜 workspace（原行为）
- `"all"`：workspace + 所有已 attach reference，reference 命中以 `@<name>/` 前缀返回
- `"reference:<name>"`：只搜指定 reference

```jsonc
// 列 workspace 内 + 所有 reference 顶层
list_files({ scope: "all" })
// 模糊搜所有 reference 里的 .ts 文件
glob({ pattern: "**/*.ts", scope: "all" })
// 在 sdk 内搜 "verifyToken" 出现位置
grep({ pattern: "verifyToken", scope: "reference:sdk" })
```

不带前缀的 `grep`/`glob`/`list_files` 调用行为不变（向后兼容 v1.2.1）。

LSP 跨 reference：`workspaceFolders` 在 initialize 时传 `[workspaceRoot, ...reference absDirs]`，gopls / tsserver 等支持 multi-root 的 server 自动跨根路由。

## description 与 hidden

- `description`：决定 reference 是否注入 `<available_references>` 段。**没填**的 reference：仍纳入权限白名单但不主动提示，避免上下文噪音。
- `hidden`：预留字段，本期不参与过滤（与 opencode 对齐），schema 接受。

## 缓存策略

| 动作 | 行为 |
|---|---|
| 启动时 | local 直接 resolve；git clone 不存在则 clone，存在则 fetch + reset |
| 定时 refresh | 每 5 分钟 git fetch + reset；新版本自动 hard reset 到 origin |
| 关 `features.references` | **不删 `~/.warpcode/repos/`**（验收硬指标），重开时复用 |
| `references_remove` | 不删缓存，下次 add 复用 |

失败退避：单 reference 连续 3 次失败后，下次重试推迟到 1 小时后（防止反复打挂的网络错误拖慢 turn）。

## CLI / TUI

CLI 启动横幅会列出已挂载的 reference（带 description 的）。TUI 同。CLI 没有 settings page，等价的命令（`warpcode references list/add/remove/refresh`）不在 v1.2.2 范围，可走 `warpcode config` 改 jsonc。

## 安全清单

- reference 目录在写入时由 PermissionGate 硬 deny + 工具层 prepare 阶段双保险
- git auth 走用户机器自己的 credential helper，**warpcode 不存凭据**
- 浅克隆 `--depth 1` —— reference 是只读源不需要历史
- 新版本 newest-wins 策略：用户本地对 reference 缓存的修改会被丢弃
- 缓存目录权限跟随 `~/.warpcode/`（用户私有）

## 不做的事

- 不写 reference 内容浏览器（VSCode 设置页只做配置管理）
- 不在 `project_overview` 里聚合 reference 内部结构
- 不支持 reference 写权限开关
- 不自动发现 `../sibling-repo` 这类邻居
- 不暴露 reference 写 LSP（`rename` / `codeAction` / `formatting`）—— reference 不可写