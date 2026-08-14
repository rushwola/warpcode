# 故障排查

> 最后更新：warpcode v0.21

第一步永远是跑自检：

```bash
warpcode doctor --skip-network   # 或 npm run dev -- doctor
```

## 错误信息对照

| 错误信息 | 原因 | 解决方法 |
|----------|------|----------|
| `No model configured...` | 没配默认模型 | `warpcode config init` 生成配置，在 `warpcode.jsonc` 里设 `model`，或在 VSCode 设置页选择 |
| `No credential for provider "xxx"...` | 该 provider 缺 API Key | `warpcode config set-key xxx`、VSCode 设置页，或设对应的环境变量（如 `OPENAI_API_KEY` / `WARPCODE_API_KEY_XXX`） |
| `unknown field "xxx" at ...` | 配置里有拼错/未知字段 | 检查 `warpcode.jsonc` 字段名（如把 `memory` 拼成 `memroy`），schema 严格拒绝未知字段 |
| `No supported shell (bash/zsh) found` | 找不到 shell | macOS/Linux 装 bash；Windows 装 Git Bash 或 WSL2 |
| `Authentication failed (401)` | API Key 错误或过期 | 检查 `~/.warpcode/auth.json`（或环境变量）里的 key，确认没有多余空格/引号 |
| `ECONNREFUSED` / `fetch failed` | 连不上 baseURL | 检查 `warpcode.jsonc` 里 provider 的 `baseURL`、网络代理、本地模型是否启动 |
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

Warpcode 会根据 shell 类型自动转换路径（Git Bash `/c/...`、WSL `/mnt/c/...`）。如果出错：
- 确认用的是 Git Bash 或 WSL，不是 CMD
- 用 `WARPCODE_SHELL=git-bash`（或 `wsl`/`powershell`）强制指定
- PowerShell 是实验性支持，bash 语法（`&&`、`grep`）可能不工作

### 模型生成的命令一直被拒绝

- 危险命令（`sudo`、`rm -rf` 等）会被硬拒绝，这是设计如此
- 用 `/mode acceptEdits` 自动批准文件编辑（bash 仍确认）
- 只在可信/隔离环境用 `/mode bypassPermissions`

### Session 文件损坏

JSONL 有坏行时，reader 会跳过坏行继续加载而不是崩溃。如果某个 session 无法恢复，直接删除 `.warpcode/sessions/<id>.jsonl` 和对应的 `.meta.json`。

### 全局安装后 `warpcode` 命令找不到

- 确认 npm global bin 在 PATH 里：`npm bin -g`
- 可能需要 `hash -r`（bash）或重开终端
- nvm 用户检查是否用了正确的 Node 版本

### 切换中文输入法时终端崩溃（macOS Terminal.app）

**症状**：在 macOS 自带"终端"app（Terminal.app）下用五笔/拼音等输入法，切换到中文时整个终端窗口闪退，crash report 显示 `Terminal.app` 的 HIToolbox/libsystem_malloc 错误。

**原因**：这是 macOS Terminal.app 自身的 bug——它的输入法（IME）菜单构造代码和 TUI 程序设置的 raw mode 冲突，触发堆内存损坏，杀掉整个终端。这不是 Warpcode 能在应用层可靠修复的。

**Warpcode 的处理**：从 v0.17.0-beta.2 起，在 macOS Terminal.app 下**自动降级到 CLI 模式**（readline 行编辑），由终端原生处理 IME，不会崩溃。你会看到一行提示：

```
[info] macOS Terminal.app + TUI 在中文输入法下有已知的终端闪退问题。
       已自动切换到 CLI 模式（终端原生行编辑，IME 完全可用）。
```

**如果你想用完整 TUI 界面**，三选一：

1. **换终端**（推荐）：[iTerm2](https://iterm2.com/)、[WezTerm](https://wezfurlong.org/wezterm/)、[Ghostty](https://ghostty.org/)、VSCode 内置终端，这些终端的 IME 实现不走 HIToolbox 那条崩溃路径
2. **强制 TUI**（已知会崩，自担风险）：`WARPCODE_FORCE_TUI=1 warpcode`
3. **CLI 模式**：直接用 `warpcode cli`，功能完全一样，只是界面是传统行模式

详见 [docs/incidents/0001-tui-ime-crash-macos-terminal.md](incidents/0001-tui-ime-crash-macos-terminal.md)。

## 反馈 bug

以上都没解决？开 GitHub issue 并贴上：

1. `warpcode doctor --json` 的输出
2. 操作系统和版本（`uname -a` 或 `winver`）
3. 复现步骤
4. 期望行为 vs 实际行为
5. 相关日志（`.warpcode/sessions/` 下最近的 jsonl）
