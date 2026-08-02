/**
 * 终端兼容性检测。
 *
 * v0.17：macOS Terminal.app 在中文输入法（五笔/拼音等 IME）下和 Ink TUI 冲突，
 * 会导致整个 Terminal.app 闪退（HIToolbox heap corruption）。
 * 详见 docs/incidents/0001-tui-ime-crash-macos-terminal.md。
 *
 * 在这些终端上默认降级到 CLI 模式（readline），让终端原生处理 IME。
 * 用户可以设置 WARPCODE_FORCE_TUI=1 强制使用 TUI。
 */

export function shouldForceCliForTerminal(): boolean {
  if (process.env.WARPCODE_FORCE_TUI === "1") return false;
  if (process.platform !== "darwin") return false;
  return process.env.TERM_PROGRAM === "Apple_Terminal";
}

export function terminalFallbackMessage(): string {
  return (
    "[info] macOS Terminal.app + TUI 在中文输入法下有已知的终端闪退问题。\n" +
    "       已自动切换到 CLI 模式（终端原生行编辑，IME 完全可用）。\n" +
    "       若想使用 Ink TUI，请换用 iTerm2/VSCode/Ghostty 终端，或设置 WARPCODE_FORCE_TUI=1。\n"
  );
}
