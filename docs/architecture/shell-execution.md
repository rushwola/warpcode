# 跨平台命令执行设计原则

本文档记录 LoopForge 在实现 `bash` / 命令执行能力时，关于跨平台差异的长期设计原则。

命令执行是 LoopForge 第一个需要直接面对操作系统差异的能力。文件读写可以通过 Workspace 抽象屏蔽大部分差异，但一旦执行 shell 命令，就会暴露在 macOS / Linux / Windows 的 shell 语法、可执行文件解析、路径格式和编码差异之下。

本文目标不是一次性实现完整跨平台执行，而是提炼一套分阶段、可演进的设计原则，并明确每个阶段的边界。部分要点来自对成熟 agent harness 源码的学习，但 LoopForge 不复制其完整复杂度。

## 为什么命令执行天然不跨平台

同一个命令字符串，在不同系统上经过完全不同的解释链：

```text
macOS / Linux:   command → /bin/sh | zsh | bash → 程序
Windows:         command → cmd.exe | PowerShell | Git Bash | WSL → 程序
```

差异主要集中在四层，逐层都可能让"在我机器上能跑"的命令在另一台机器失败。

### 1. shell 语法层

不同 shell 的语法不一致：

- 变量展开：`$VAR`（POSIX） / `%VAR%`（cmd） / `$env:VAR`（PowerShell）
- 逻辑连接：`&&` / `||` 在 PowerShell 5.1 不支持，7+ 才支持
- 管道、重定向、通配符、引号转义规则各不相同

### 2. 可执行文件解析层

- Windows 上 `npm` / `npx` / `yarn` / `pnpm` 实际是 `npm.cmd` 等批处理脚本，必须由 shell 解释；`shell: false` 直接 `spawn("npm", ...)` 会报 `ENOENT`
- 扩展名差异：`.exe` / `.cmd` / `.bat`，以及 `PATHEXT` 行为
- 命令本身是否存在：`ls` / `rm` / `cat` 在原生 Windows 上没有对应命令

### 3. 路径格式层

- Windows 原生路径 `C:\foo\bar` 与 Git Bash 需要的 POSIX 路径 `/c/foo/bar` 不同
- Node.js 文件 API 需要原生路径，而传给 Git Bash 的命令内部需要 POSIX 路径
- 同一次执行里，宿主侧和 shell 侧可能需要两种路径表示

### 4. 输出编码层

- 换行：Windows 常见 `\r\n`，POSIX 是 `\n`
- 控制台编码：Windows 可能出现非 UTF-8 输出（中文乱码等）

## 核心结论：command + args 只解决第一层

把命令拆成 `command + args` 并使用 `shell: false`，只能消除 **shell 语法层** 的差异（引号、注入、`$VAR` 等），无法解决可执行文件解析、路径格式和编码差异。

因此"分开传参就跨平台了"是一个常见误解。真正的跨平台需要在多层分别处理，且应该分阶段推进，而不是在早期一次做完。

## 分阶段策略

LoopForge 对命令执行采用渐进式策略，每个阶段都保持可运行、可验证。

### v0.6：最小本地 shell command runner

- 使用 `spawn(command, { shell: true, cwd: workspaceRoot })`
- 工具名叫 `bash`，但本质是"本地 shell command runner"：由 Node.js 按平台选择默认 shell（POSIX 下 `/bin/sh` 等，Windows 下 `cmd.exe`）
- 优先支持跨平台相对稳定的命令：`npm test` / `npm run typecheck` / `npm run build`
- 通过用户确认、timeout、输出截断接受 shell 解析风险
- 不追求严格跨平台，不做 shell 抽象

这一阶段的目标是先跑通 verify loop，而不是先解决平台差异。

### v0.6.2：引入 ShellProvider 抽象与平台适配

把"不同 shell 的差异"收敛到一个统一抽象后面，让上层执行逻辑只负责 spawn 和收集输出，不感知具体是哪种 shell。

建议的接口形态（思路，不是最终代码）：

```ts
type ShellProvider = {
  type: "bash" | "powershell";
  shellPath: string;
  /** 把用户命令包装成该 shell 实际执行的命令字符串。 */
  buildExecCommand(command: string): Promise<{ commandString: string }>;
  /** 传给 spawn 的 shell 参数，例如 bash 的 ['-c', commandString]。 */
  getSpawnArgs(commandString: string): string[];
  /** 该 shell 需要补充的环境变量。 */
  getEnvironmentOverrides(command: string): Promise<Record<string, string>>;
};
```

上层只做：

```ts
spawn(provider.shellPath, provider.getSpawnArgs(commandString), { cwd, env });
```

这样新增 shell 类型时，不需要改执行主流程。

> 关于 `type` 字段：它表示 **shell 语义家族**，而不是具体二进制。POSIX 家族（`bash` / `zsh` / `sh`）命令构建方式基本一致（`-c`、管道、`&&`、引号规则），统一归为 `"bash"` 一类。macOS 从 Catalina 起默认 shell 是 zsh，但它也走 bash provider；只在少数命令上按实际 shell 做差异处理，例如禁用 extended glob 时 bash 用 `shopt -u extglob`、zsh 用 `setopt NO_EXTENDED_GLOB`。因此 `type: "bash"` 并不意味着排斥 zsh。

这一阶段应同时处理的平台适配要点：

- **shell 探测**：用 `which` 查找 `bash` / `zsh` 等，配合候选路径（`/bin`、`/usr/bin`、`/opt/homebrew/bin`）和可执行性检查，而不是硬编码 `/bin/sh`；尊重 `$SHELL` 偏好
- **默认全平台 bash，不自动切 PowerShell**：Windows 默认仍假设 Git Bash / WSL，避免破坏已有 bash 习惯；是否使用 PowerShell 由显式配置决定
- **Windows 包管理器**：`npm` / `npx` 等按 `process.platform` 补 `.cmd`，或借助 `cross-spawn` 这类库抹平
- **路径转换**：需要时在原生路径与 POSIX 路径之间转换（宿主侧用原生，Git Bash 命令内部用 POSIX）
- **常见误用重写**：例如模型常误写的 `2>nul`，在 POSIX bash 里会生成名为 `nul` 的文件，可做防御性重写
- **更安全的执行模式**：在需要时提供 `command + args`（`shell: false`）模式，消除 shell 语法层风险，便于安全分类

是否引入第三方库（如 `cross-spawn`）应遵循"只在当前阶段确实需要时再引入"的项目原则；能用内置 `child_process` + 少量平台判断解决的，优先自实现。

#### v0.6.2 当前实现状态与 Windows 局限

v0.6.2 已落地的：ShellProvider 抽象（`src/shell/`）、bash provider、shell 路径探测、环境变量白名单、进程树终止。但 Windows 支持目前是**有意的部分实现**，存在以下已知局限：

- **shell 探测偏 POSIX**：`detectShellPath()` 只在 `/bin`、`/usr/bin`、`/usr/local/bin`、`/opt/homebrew/bin` 找 bash / zsh，并参考 `$SHELL`。它**不探测** Windows Git Bash 的常见安装位置（如 `C:\Program Files\Git\bin`）。
  - 在普通 CMD / PowerShell 里启动 LoopForge：即使装了 Git Bash 也探测不到 → 抛"未找到 shell"错误。
  - 在 Git Bash 终端里启动：`$SHELL` 可能指向 bash，从而探测成功。
- **不支持 WSL 调用**：没有处理 `wsl.exe` / `wsl bash` 这种调用方式。
- **未做 Windows 深层适配**：路径转换（`C:\foo` ↔ `/c/foo`）、`npm` → `npm.cmd`、`2>nul` 误用重写、Windows 进程树语义等都未实现（`terminateProcessTree` 在 Windows 走 `taskkill /T`，但 detached 进程组语义与 POSIX 不同）。

也就是说：**当前 bash 工具主要面向 macOS / Linux，以及在 Git Bash 终端内启动的 Windows**。纯 Windows（CMD/PowerShell 启动、或仅装 WSL）下，bash 工具会清晰报错提示安装 Git Bash / WSL，而不是静默失败。完整的 Windows 支持（Git Bash 路径探测、WSL 调用、路径转换、PowerShell provider）规划在 **v0.16 开源可用版本**——届时项目要公开给别人试用，Windows 无缝支持才真正重要，且更可能在真实 Windows 环境得到验证。它不在 v0.6.2 范围内，避免做成"看起来支持、实际处处是坑"的半成品。

### v1.1：OS-level Shell Sandbox

在更高自动化场景下，再评估系统级隔离（容器 / sandbox backend / 临时 HOME / 默认禁网 / 资源限制 / 进程树隔离）。这属于安全增强，不是跨平台兼容本身，详见 roadmap 中长期路线。

## 设计原则小结

1. **不要假装 command + args 解决了跨平台**：它只消除 shell 语法层差异。
2. **差异收敛到 ShellProvider**：上层执行逻辑保持 shell 无关。
3. **默认 bash，不自动 flip PowerShell**：减少心智负担，保护已有用户习惯。
4. **shell 路径靠探测，不靠硬编码**：用 `which` + 候选路径 + 可执行性检查。
5. **Windows 特例显式处理**：`.cmd` 包装、路径转换、误用重写，集中在 provider 内部。
6. **分阶段演进**：v0.6 先可用，v0.6.2 再抽象与适配，v1.1 再做系统级 sandbox。
7. **依赖最少优先**：内置 `child_process` 能解决就不引第三方库，确需时再引入。

## 参考

- 成熟 agent harness 通常用"ShellProvider 抽象 + 平台探测 + Windows 特例处理"的组合解决跨平台问题，而不是单纯依赖 `command + args` 或某个库。
- 相关阶段文档：[v0.6 Bash & Test Runner](../stages/v0.6-bash-test-runner.md)。
