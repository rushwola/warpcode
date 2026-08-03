/**
 * WebviewViewProvider for the Warpcode sidebar.
 *
 * Serves the chat UI HTML, relays messages between the webview and the
 * runtime host, and opens files in the editor on request.
 */

import * as vscode from "vscode";
import { ensureEnv, readConfig, writeConfig, getConfigPath } from "../config.js";
import { BashPseudoTerminal } from "../bash-pty.js";
import { log, error } from "../logger.js";
import {
  VscodeRuntimeHost,
  type HostToWebviewMessage,
  type WebviewToHostMessage,
} from "./runtime-host.js";

export class WarpcodeViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private host: VscodeRuntimeHost | undefined;
  private bashTerminal: vscode.Terminal | undefined;
  private bashPty: BashPseudoTerminal | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly context: vscode.ExtensionContext,
  ) {}

  async resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg: WebviewToHostMessage) => {
      log("received message", msg?.type);
      void this.handleMessage(msg);
    });

    webviewView.onDidDispose(() => {
      this.host?.dispose();
      this.host = undefined;
    });

    // 下发版本号等元信息。Chat 界面常驻，不再根据配置决定显示什么。
    const version = vscode.extensions.getExtension("rushwola.warpcode")?.packageJSON?.version ?? "";
    await webviewView.webview.postMessage({
      type: "initial_state",
      version,
    } satisfies HostToWebviewMessage);

    // 不在这里主动启动 runtime——改为用户首次发消息时懒加载，
    // 这样未配置的用户打开侧边栏不会立刻报错。
  }

  /**
   * Lazily create and start the runtime host. Can be called after the user
   * saves the setup form.
   */
  async startRuntime(): Promise<void> {
    if (this.host) return;
    const ok = await ensureEnv();
    if (!ok) {
      this.view?.webview.postMessage({ type: "runtime_failed", error: "Missing configuration." } satisfies HostToWebviewMessage);
      return;
    }
    // cwd is the workspace root when a folder is open. If no folder is
    // open (single-file mode), fall back to the extension's global storage
    // path so sessions and .warpcode/ data have somewhere writable to live.
    // process.cwd() in an extension host is often "/" (read-only), which
    // causes ENOENT/EACCES errors when creating .warpcode/sessions.
    const workspaceFolders = vscode.workspace.workspaceFolders;
    const workspaceRoot = workspaceFolders?.[0]?.uri.fsPath;
    log("startRuntime:", {
      workspaceFolderCount: workspaceFolders?.length ?? 0,
      workspaceRoot,
      globalStoragePath: this.context.globalStorageUri.fsPath,
      processCwd: process.cwd(),
      home: process.env.HOME,
    });
    // globalStorageUri is a per-extension directory VSCode manages; it
    // exists for the lifetime of the extension and is always writable.
    // We mkdir it defensively because it may not exist on first run.
    try {
      await vscode.workspace.fs.createDirectory(this.context.globalStorageUri);
    } catch (err) {
      error("failed to create globalStorage", err);
    }
    // Prefer workspace root if a folder is open; otherwise use the
    // extension's global storage path as a writable fallback. We never
    // want process.cwd() here because it's "/" in the extension host.
    const cwd =
      workspaceRoot && workspaceRoot !== "/"
        ? workspaceRoot
        : this.context.globalStorageUri.fsPath;
    log("using cwd =", cwd);

    // Set up a PseudoTerminal that tees bash output into the VSCode Terminal
    // panel. The BashPseudoTerminal constructor also wraps getShellProvider()
    // so bash tool commands are visible as they run.
    this.bashPty = new BashPseudoTerminal(cwd);
    this.bashTerminal = vscode.window.createTerminal({
      name: "Warpcode",
      pty: this.bashPty,
    });

    this.host = new VscodeRuntimeHost(cwd, (msg) => {
      this.view?.webview.postMessage(msg);
    });
    this.host.ensureStarted().catch((err) => {
      // runtime_failed is already posted inside ensureStarted; log for debug
      error("runtime start failed", err);
    });
  }

  private async handleMessage(msg: WebviewToHostMessage): Promise<void> {
    switch (msg.type) {
      case "get_config": {
        const cfg = readConfig();
        await this.view?.webview.postMessage({
          type: "config_data",
          model: cfg.model,
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          provider: cfg.provider,
          configPath: getConfigPath(),
        } satisfies HostToWebviewMessage);
        return;
      }
      case "save_config": {
        await writeConfig({
          model: msg.model || null,
          baseUrl: msg.baseUrl || null,
          apiKey: msg.apiKey || null,
          provider: msg.provider || null,
        });
        // 把新配置同步到 process.env，这样后面重建 runtime 时用的是新值
        // （注意：已创建的 runtime 不会受影响，必须 dispose 后重建才会变）
        await ensureEnv();
        await this.view?.webview.postMessage({ type: "config_saved" } satisfies HostToWebviewMessage);
        // dispose 掉当前 runtime，下次发消息时重新创建并读取新配置（下一次生效）
        if (this.host) {
          this.host.dispose();
          this.host = undefined;
          this.bashTerminal?.dispose();
          this.bashTerminal = undefined;
          this.bashPty = undefined;
        }
        return;
      }
      case "open_file": {
        const uri = vscode.Uri.file(msg.path);
        const opts: vscode.TextDocumentShowOptions = {};
        if (typeof msg.line === "number") {
          opts.selection = new vscode.Range(msg.line, 0, msg.line, 0);
        }
        await vscode.window.showTextDocument(uri, opts);
        return;
      }
      case "show_terminal": {
        this.bashTerminal?.show(true);
        return;
      }
      case "send_message":
      case "permission_response":
      case "cancel":
      case "clear":
      case "set_mode": {
        // 懒加载 runtime：首次交互时才启动。
        if (!this.host) {
          await this.startRuntime();
        }
        if (this.host) {
          await this.host.send(msg);
        } else {
          error("host not available after startRuntime");
          await this.view?.webview.postMessage({
            type: "error",
            message: "Runtime failed to start. Check API key/model settings.",
          } satisfies HostToWebviewMessage);
        }
        return;
      }
    }
  }

  async reload(): Promise<void> {
    if (this.view) {
      this.view.webview.html = this.getHtml(this.view.webview);
    }
  }

  dispose(): void {
    this.host?.dispose();
    this.host = undefined;
  }

  private getHtml(webview: vscode.Webview): string {
    // The webview bundle is produced by scripts/build-vscode.mjs into
    // vscode/dist/webview.js and shipped inside the .vsix. This path is
    // stable across F5 debug (extensionDevelopmentPath = vscode/) and
    // Marketplace install (extensionUri = ~/.vscode/extensions/...),
    // because vscode/package.json declares main: ./dist/extension.js.
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js"),
    );
    const nonce = getNonce();
    // CSP with nonce and cspSource. connect-src allows source map fetch.
    const csp = `default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; connect-src ${webview.cspSource} https:;`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Warpcode</title>
  <style>
    :root {
      --bg: var(--vscode-sideBar-background);
      --fg: var(--vscode-sideBar-foreground);
      --border: var(--vscode-panel-border, rgba(255,255,255,0.1));
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border, transparent);
      --btn-bg: var(--vscode-button-background);
      --btn-fg: var(--vscode-button-foreground);
      --btn-hover: var(--vscode-button-hoverBackground);
      --tool-bg: var(--vscode-textCodeBlock-background, rgba(255,255,255,0.05));
      --error: var(--vscode-errorForeground);
      --info: var(--vscode-descriptionForeground);
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; height: 100%; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); color: var(--fg); background: var(--bg); }
    #app { display: flex; flex-direction: column; height: 100vh; }
    #messages { flex: 1; overflow-y: auto; padding: 8px 12px; }
    .msg { margin-bottom: 10px; line-height: 1.45; word-wrap: break-word; }
    .msg.user { color: var(--vscode-foreground); }
    .msg.assistant { color: var(--vscode-foreground); }
    .msg .role { font-weight: 600; margin-bottom: 2px; opacity: 0.8; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
    .msg pre { background: var(--tool-bg); padding: 8px; border-radius: 4px; overflow-x: auto; margin: 4px 0; font-family: var(--vscode-editor-font-family); font-size: 12px; }
    .msg code { font-family: var(--vscode-editor-font-family); font-size: 12px; }
    .tool-card { background: var(--tool-bg); border-left: 2px solid var(--vscode-charts-blue); padding: 6px 8px; border-radius: 3px; margin: 4px 0; font-size: 12px; }
    .tool-card.failed { border-left-color: var(--error); }
    .tool-name { font-weight: 600; }
    .tool-duration { opacity: 0.6; margin-left: 6px; }
    .perm { background: var(--tool-bg); border: 1px solid var(--vscode-inputValidation-warningBorder, orange); padding: 8px; border-radius: 4px; margin: 6px 0; }
    .perm button { margin-right: 6px; }
    .status { font-size: 11px; opacity: 0.7; padding: 4px 12px; border-top: 1px solid var(--border); }
    #input-area { border-top: 1px solid var(--border); padding: 8px; display: flex; flex-direction: column; gap: 6px; }
    textarea { width: 100%; min-height: 44px; max-height: 160px; resize: vertical; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 6px 8px; border-radius: 3px; font-family: inherit; font-size: inherit; }
    textarea:focus { outline: 1px solid var(--vscode-focusBorder); }
    button { background: var(--btn-bg); color: var(--btn-fg); border: 0; padding: 4px 10px; border-radius: 2px; cursor: pointer; font-size: 12px; }
    button:hover { background: var(--btn-hover); }
    button.secondary { background: transparent; color: var(--fg); border: 1px solid var(--border); }
    /* 标题栏 */
    .chat-header { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-bottom: 1px solid var(--border); }
    .icon-btn { font-size: 11px; padding: 2px 8px; }
    /* 欢迎消息 */
    .welcome { padding: 8px 4px; }
    /* 设置页 */
    .settings-page { display: flex; flex-direction: column; height: 100vh; }
    .settings-header { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-bottom: 1px solid var(--border); }
    .settings-body { flex: 1; overflow-y: auto; padding: 12px; }
    .settings-body input { width: 100%; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 5px 8px; border-radius: 3px; }
    /* 旧的 setup 类保留，兼容已移除的 SetupForm（无引用但保险） */
    .setup { padding: 12px; }
    .setup input { width: 100%; margin-bottom: 8px; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 5px 8px; border-radius: 3px; }
    .error-banner { color: var(--error); padding: 6px 12px; font-size: 12px; }
    .delta, .md p { white-space: pre-wrap; margin: 0 0 8px; line-height: 1.5; }
    .md h1, .md h2, .md h3, .md h4 { margin: 12px 0 6px; }
    .md h1 { font-size: 15px; } .md h2 { font-size: 14px; } .md h3 { font-size: 13px; }
    .md ul, .md ol { margin: 4px 0 8px 20px; padding: 0; }
    .md li { margin: 2px 0; }
    .md blockquote { border-left: 3px solid var(--vscode-textBlockQuote-border); padding-left: 8px; opacity: 0.85; margin: 4px 0; }
    .md a { color: var(--vscode-textLink-foreground); }
    .md pre.code { background: var(--tool-bg); padding: 8px; border-radius: 4px; overflow-x: auto; margin: 6px 0; }
    .md code { font-family: var(--vscode-editor-font-family); font-size: 12px; background: var(--tool-bg); padding: 1px 4px; border-radius: 2px; }
    .md pre.code code { background: none; padding: 0; }
    .md strong { font-weight: 600; }
    .md em { font-style: italic; }
    pre.diff { background: var(--tool-bg); padding: 6px 8px; border-radius: 3px; font-family: var(--vscode-editor-font-family); font-size: 12px; margin: 4px 0; }
    .diff-line { white-space: pre; }
    .diff-line.add { color: var(--vscode-gitDecoration-addedResourceForeground); }
    .diff-line.del { color: var(--vscode-gitDecoration-deletedResourceForeground); }
    .diff-line.hunk { color: var(--vscode-textBlockQuote-border); font-weight: 600; }
    button + button { margin-left: 6px; }
  </style>
</head>
<body>
  <div id="app"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}
