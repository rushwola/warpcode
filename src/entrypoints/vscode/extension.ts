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
  provider = new WarpcodeViewProvider(context.extensionUri, context.secrets, context);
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
}

export function deactivate(): void {
  provider?.dispose();
  provider = undefined;
}
