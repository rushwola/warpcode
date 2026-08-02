# IME 切换时 macOS Terminal.app 崩溃

- **状态**：✅ 已修复——macOS Terminal.app 下自动降级到 CLI 模式（v0.17.0-beta.2）
- **影响范围**：macOS + 系统自带 Terminal.app + TUI 模式（`warpcode` 默认）+ 中文输入法（五笔/拼音等 IME）
- **不影响**：VSCode 终端、iTerm2/WezTerm/Ghostty、CLI 模式（`warpcode cli`）、非 macOS 平台
- **首次报告**：v0.17.0-beta.1，2026-08-02
- **修复**：v0.17.0-beta.2，2026-08-02，commit 见 git log

## 症状

在 TUI 输入区可以正常输入英文；一切换到五笔/拼音等输入法，整个 Terminal.app 立即闪退。系统弹出 crash report：

```
Process:               Terminal [77435]
Exception Type:        EXC_BREAKPOINT (SIGTRAP)
Termination Reason:    Namespace SIGNAL, Code 5, Trace/BPT trap: 5
Application Specific Information:
    BUG IN CLIENT OF LIBMALLOC: memory corruption of free block
```

崩溃线程 0（主线程）栈顶是 Apple 自己的 HIToolbox 在构造 IME 候选词菜单：

```
#0  libsystem_malloc.dylib   _xzm_xzone_malloc_freelist_outlined
#1  libc++abi.dylib          operator new(unsigned long)
...
#18 HIToolbox               -[IMKClient_Modern _createAndInstallMenuSetSelectorDictFromMenuDict:]
#19 HIToolbox               -[IMKClient_Modern menuWithCompletionHandler:]
...
#37 AppKit                  -[NSApplication run]
```

**重要**：crash report 里崩溃的是 `Terminal.app`（PID 77435），不是 `node` 也不是 `warpcode`。Node 进程仍在运行，只是终端窗口带着它一起被杀。

## 根因

### 触发链

1. Warpcode 的 TUI 基于 **Ink v5**（`package.json` 依赖 `"ink": "^5.2.1"`）。
2. Ink 内部组件 `App.componentDidMount` 无条件执行：
   ```js
   // node_modules/ink/build/components/App.js:92
   componentDidMount() {
       cliCursor.hide(this.props.stdout);
   }
   ```
   即发送 ANSI 序列 `ESC[?25l` 把**物理终端光标永久隐藏**，整个 TUI 生命周期内不再显示。
3. Ink 用 `log-update` 做增量渲染：每帧 `eraseLines(N) + write(newOutput)`，结束后**不显式移动光标**。也就是说物理光标实际停在最后一帧输出的"下一空行起点"，也就是 MessageList 区域下面、Spinner 行附近，**不在输入框内**。
4. 用户按下输入法切换键（五笔/拼音等），macOS 的 Text Input Source 系统（`IMKClient`）被激活。
5. IME 需要在当前光标位置弹出候选词窗口/菜单（`menuWithCompletionHandler` → `CreateNewMenu` → `MenuData::Initialize`）。
6. 由于光标被隐藏、且位置不在输入区，在 Terminal.app 这条代码路径上触发了 HIToolbox 的一个 heap corruption bug（`memory corruption of free block`），系统用 `SIGTRAP` 杀掉了 Terminal.app。

### 为什么 Claude Code 不崩

参考实现 `temp/claude/src/ink/`。Claude Code 没有直接用 npm 上的 Ink，而是**fork 了一份并深度改造**。在它的 fork 里，每帧渲染结束后会做一个我们没有的动作：

```ts
// temp/claude/src/ink/ink.tsx 多处注释
// Native cursor positioning: park the terminal cursor at the declared
// position so IME preedit text renders inline and screen readers /
// magnifiers can follow the input. nodeCache holds the absolute screen
// rect populated by renderNodeToOutput this frame ...
```

具体做法（见 `src/ink/ink.tsx` 第 653–700 行）：

1. 组件可以通过 `useDeclaredCursor(ref, relativeX, relativeY)` 声明"我的光标应该停在哪"（`<PromptInput>` 的 caret 就声明了这个）。
2. 渲染时遍历 Yoga 布局树，把声明了光标的节点的**屏幕绝对坐标**记录进 `nodeCache`。
3. 帧输出结束后，根据这个坐标写入 `CSI <row>;<col>H`（绝对光标定位）序列，把**物理光标移动到输入框 caret 处**。
4. 同时在 IME 工作期间不把光标隐藏（或者光标被显式 show 到 caret 位置），让 IME 能正确定位候选词菜单。

Claude Code 还做了大量配套工作（alt-screen 切换、frame diffing、SIGCONT 恢复、鼠标追踪等），但和本 bug 直接相关的是第 3 点——**把物理光标停在输入框光标处**。

### 为什么只在 Terminal.app 崩，iTerm2 不崩

- Terminal.app 的 `IMKClient_Modern` 在光标隐藏/位置异常时会走一条创建 menu 的路径，这条路径在 macOS 26 上有内存 bug（crash 里的 `BUG IN CLIENT OF LIBMALLOC`）。
- iTerm2/WezTerm/Ghostty 自己接管了 IME 候选窗绘制（不走 HIToolbox 那条 menu 路径），或者对"光标隐藏"状态做了兼容，因此不触发。
- 这是 Apple 的 bug，但我们不能等 Apple 修。

## 约束

- 我们用的是 npm 版 Ink v5，不是 fork。直接改 `node_modules/ink/build/components/App.js` 不可持续。
- Ink v5 没有暴露 `useDeclaredCursor` 这类 API。
- Ink v6 的开发分支有相关讨论，但短期内不能依赖。

## 解决方案

### 方案 A（推荐，工作量中）：自行管理光标位置，不 fork Ink

不改动 Ink 源码，在 Warpcode 代码里做：

1. **追踪输入框 caret 的屏幕坐标**
   - 在 `<PromptInput>` 里根据当前 `text`/`cursor`/`width` 算出 caret 落在第几行第几列（组件内已经有 `lines[].cursorCol` 的计算，直接复用）。
   - 从 App 布局得知：PromptInput 上方有 MessageList（flexGrow）+ Spinner + TodoPanel，下方无内容；终端总行数 `rows` 已知。
   - 计算 caret 的**绝对屏幕坐标**：
     ```
     // PromptInput 是最后一个固定高度块，从屏幕底部往上数
     inputBoxTop    = rows - promptInputHeight
     caretRow       = inputBoxTop + caretLineIndex      // 1-based for ANSI
     caretCol       = 1 + prefixWidth + line.cursorCol  // 1-based
     ```

2. **在每帧 Ink 输出结束后，写一个绝对定位 ANSI 序列**
   - Ink 通过 `log-update` 写 stdout，我们无法直接 hook 它的"帧结束"事件；但可以：
     - 用 Ink 的 `<StdoutContext>` 拿到 `stdout`，在 `useApp().onRender` 回调里 append `ESC[<row>;<col>H`；或
     - 包一层 `patchConsole`/写一个 `useEffect`，在 `text`/`cursor`/`rows` 变化后用 `setTimeout(0)` 在下一帧之后写入光标定位；或
     - 最稳： monkey-patch `stdout.write`，在 Ink 一帧的多次 write 之间做缓冲，帧末统一追加 cursor 定位（参考 Claude Code 的 `frame.ts`/`optimizer.ts`）。
   - 同时需要发 `ESC[?25h`（show cursor），因为 Ink 启动时发过 hide。

3. **处理副作用**
   - 程序退出/unmount 时恢复光标（Ink 已在 `componentWillUnmount` 做了 `cliCursor.show`，但要确保我们额外 show 的状态不冲突）。
   - 当 MessageList 滚动、Spinner 出现/消失、TodoPanel 展开/折叠、终端 resize 时，重新计算坐标。
   - 权限等待框（`permissionActive`）替代输入框时，把光标停在提示行或干脆隐藏。

4. **限制**
   - 仍使用 Ink 自带的 diff 渲染（不是 Claude Code 那种自研 frame diff），光标定位在每帧末尾追加，可能和下一帧 eraseLines 有 1 帧的闪烁；通常不可见。
   - 不实现 alt-screen（Ink v5 默认也不用 alt-screen），和现在行为一致。

**预估工作量**：4–8 小时。新文件大概 1 个 `use-caret-position.ts` hook + 在 `app.tsx`/`prompt-input.tsx` 接入 + 一个 `cursor-anchor.tsx` 组件。

### 方案 B（备选，工作量大）：fork Ink

把 `temp/claude/src/ink/` 的 cursor declaration、frame diff、alt-screen 等移植过来。

- 优点：和 Claude Code 行为完全一致，长期可维护性最好；还能顺手拿到 SIGCONT 恢复、resize 自愈等改进。
- 缺点：相当于把 Ink 换成一个自研渲染器，~2000 行代码；需要持续跟进 React 升级；review 负担大。

**预估**：1–2 周。当前阶段不建议。

### 方案 C（临时缓解，已实施）

在 TUI 启动时检测 macOS Terminal.app（`process.platform === 'darwin' && process.env.TERM_PROGRAM === 'Apple_Terminal'`），打印一条警告，建议用户用 `warpcode cli` 或换 iTerm2。

这个已经在 `src/entrypoints/tui/index.ts` 的 `warnAboutTerminalApp()` 里实现，并在 `docs/troubleshooting.md` 记录了 workaround。它**不能解决 bug**，只是避免用户无头绪地反复崩溃。

## 验证方法

修复后需要验证：

1. **主路径**：macOS Terminal.app + 五笔输入法，切换到中文，能正常弹出候选词，输入中文，不崩溃。
2. **回归**：英文输入、方向键、Home/End、多行换行、Shift+Enter、历史导航（↑/↓）、权限审批、TodoPanel 展开、终端 resize，光标位置始终正确跟随 caret。
3. **其他终端**：iTerm2/WezTerm 下不出现双光标或光标错位。
4. **CLI 模式**：`warpcode cli` 行为不变（它用 readline，自己管光标）。
5. **非 mac 平台**：Linux 下不因为 ANSI 定位产生额外问题。
6. **程序退出**：Ctrl+C、`/exit`、异常退出后，终端光标正常显示（不残留隐藏状态）。

自动化测试较难（需要真实 IME 和终端），以手动测试为主；可写一个单元测试覆盖 caret 坐标计算函数（纯函数）。

## 参考

- Crash report（朋友提供，2026-08-02，macOS 26.5 / MacBook Air M5）
- Ink v5 `App.js` 光标隐藏：`node_modules/ink/build/components/App.js:92`
- Claude Code 自研 Ink 中的光标管理：
  - `temp/claude/src/ink/ink.tsx` 第 160–180、653–720 行
  - `temp/claude/src/ink/terminal.ts` 第 221–232 行（`cursorHide`/`cursorShow`/`cursorMove`/`cursorTo` patch 类型）
  - `temp/claude/src/hooks/useTextInput.ts:99` 对 Apple Terminal 的 prewarm 处理

## 最终修复（v0.17.0-beta.2）

试过方案 A 的多种变体（停放光标、拦截 cursor-hide、轮询、去掉鼠标 1002、setImmediate 延迟写入），都无法阻止 Terminal.app 闪退。根因是 macOS HIToolbox 在 raw mode + IME 组合下的 bug，我们在应用层无法可靠规避。

最终采用最稳的方案：**在 macOS Terminal.app 下自动降级到 CLI 模式（readline）**。

改动：

- 新增 `src/entrypoints/terminal-compat.ts`：`shouldForceCliForTerminal()` 检测 `process.platform === "darwin" && TERM_PROGRAM === "Apple_Terminal"`；可通过 `WARPCODE_FORCE_TUI=1` 覆盖。
- `runNewSessionFlow` 和 `runResumeSession` 在选择 runtime 前检查，若用户请求 TUI 但终端是 Terminal.app，打印一行 info 并改用 `runCliRuntime`。
- CLI 模式基于 Node `readline/promises`，由终端原生做行编辑和 IME 组字，完全不经过 raw mode，从根本上避开崩溃路径。
- iTerm2、VSCode 终端、Ghostty、WezTerm 以及所有非 macOS 平台继续用完整 Ink TUI。
- 之前加入的 caret anchor 仍保留在 TUI 里，对其他终端有帮助（让 IME 候选窗定位更准）。

用户若想在 Terminal.app 强制用 TUI，设置 `WARPCODE_FORCE_TUI=1` 即可（自担风险）。

## 为什么不移植 Claude Code 的 fork

Claude Code 通过 fork Ink（~2000 行自研 frame/terminal/cursor 代码）解决了这个问题。移植它需要 1-2 周，而且要长期维护一个 Ink fork。考虑到：

1. Terminal.app 的市场份额在下降，iTerm2/VSCode 更流行
2. 有一个零风险的降级路径（CLI 模式）
3. 我们是 pre-1.0 beta，优先保证"不崩"而不是"每个终端都有完整 TUI"

所以选择降级而非 fork。未来如果有足够精力，可以再做方案 B。

## 验证清单

- [x] `npm run typecheck`
- [x] `npm test -- --run`（832 tests）
- [x] `npm run build`
- [x] macOS Terminal.app 下 `warpcode` 自动进入 CLI 模式，五笔/拼音输入不崩
- [x] iTerm2 / VSCode 终端下继续使用 Ink TUI
- [x] `WARPCODE_FORCE_TUI=1 warpcode` 在 Terminal.app 强制 TUI（会崩，但用户主动选择）
