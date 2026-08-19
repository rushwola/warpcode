/**
 * VSCode extension entry point.
 *
 * Registers the Warpcode sidebar webview and commands. Runtime hosting is
 * delegated to VscodeRuntimeHost once the webview is ready and configuration
 * is present.
 */

import * as vscode from "vscode";
import { WarpcodeViewProvider } from "./webview/provider.js";
import { initLogger, log } from "./logger.js";

let provider: WarpcodeViewProvider | undefined;

export function activate(context: vscode.ExtensionContext): void {
  initLogger(context);
  log("extension activating");
  provider = new WarpcodeViewProvider(context.extensionUri, context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      "warpcode.chatView",
      provider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("warpcode.openChat", async () => {
      await vscode.commands.executeCommand("workbench.view.extension.warpcode-sidebar");
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("warpcode.reload", async () => {
      await provider?.reload();
    }),
  );

  // v1.1 LSP：右下角状态栏项点击 → 列出 language server 与设置入口。
  context.subscriptions.push(
    vscode.commands.registerCommand("warpcode.showLspServers", async () => {
      await provider?.showLspQuickPick();
    }),
  );
}

/**
 * 返回 dispose 的 thenable：VSCode 会在重载窗口/停用扩展时 await 它，让 LSP/MCP 有
 * 时间干净地关闭（client.shutdown → 进程树 SIGTERM/SIGKILL），避免留下 detached 孤儿进程。
 * dispose() 内部有 3s 硬上限，不会无限阻塞 VSCode 拆卸。
 */
export function deactivate(): Thenable<void> | undefined {
  const p = provider?.dispose();
  provider = undefined;
  return p;
}
