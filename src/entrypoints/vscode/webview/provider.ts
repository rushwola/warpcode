/**
 * WebviewViewProvider for the Warpcode sidebar.
 *
 * Manages the webview lifecycle, serves HTML (Vite dev server in development,
 * bundled assets in production), and routes messages between the webview and
 * the runtime host.
 */

import * as vscode from "vscode";
import { ensureEnv, isConfigured } from "../config.js";
import { VscodeRuntimeHost } from "./runtime-host.js";

const DEV_SERVER_URL = "http://localhost:5173";

export class WarpcodeViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private host: VscodeRuntimeHost | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly secrets: vscode.SecretStorage,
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

    webviewView.webview.onDidReceiveMessage((msg) => {
      void this.handleMessage(msg);
    });

    webviewView.onDidDispose(() => {
      this.host?.dispose();
      this.host = undefined;
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    // In dev, load from Vite. In prod, load bundled assets from dist-vscode/webview.
    const isDev = process.env.VSCODE_DEBUG === "1";
    if (isDev) {
      return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src 'unsafe-inline' ${webview.cspSource}; script-src 'unsafe-eval' ${DEV_SERVER_URL} http://localhost:*; connect-src ws://localhost:* http://localhost:*;">
  <title>Warpcode</title>
</head>
<body>
  <div id="app"></div>
  <script type="module" src="${DEV_SERVER_URL}/src/entrypoints/vscode/webview/main.tsx"></script>
</body>
</html>`;
    }

    // Production: bundle must be built separately (Vite build in a later phase).
    // For Phase 1 we keep it simple and render a placeholder so F5 works.
    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline';">
  <title>Warpcode</title>
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); padding: 12px; margin: 0; }
    h1 { font-size: 14px; margin: 0 0 8px; }
    p { font-size: 12px; opacity: 0.8; margin: 0 0 12px; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; padding: 6px 12px; cursor: pointer; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    input { width: 100%; box-sizing: border-box; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 4px 6px; margin-bottom: 8px; }
  </style>
</head>
<body>
  <h1>Warpcode</h1>
  <div id="setup">
    <p>Configure your OpenAI-compatible LLM access to get started.</p>
    <input id="model" placeholder="Model (e.g. deepseek-chat)" />
    <input id="baseUrl" placeholder="Base URL (e.g. https://api.deepseek.com/v1)" />
    <input id="apiKey" type="password" placeholder="API key" />
    <button id="save">Save</button>
    <p id="status" style="margin-top:8px;color:var(--vscode-errorForeground)"></p>
  </div>
  <script>
    const vscode = acquireVsCodeApi();
    document.getElementById('save').addEventListener('click', () => {
      const model = document.getElementById('model').value.trim();
      const baseUrl = document.getElementById('baseUrl').value.trim();
      const apiKey = document.getElementById('apiKey').value.trim();
      const status = document.getElementById('status');
      if (!model || !baseUrl || !apiKey) {
        status.textContent = 'All three fields are required.';
        return;
      }
      vscode.postMessage({ type: 'save_config', model, baseUrl, apiKey });
    });
    window.addEventListener('message', (e) => {
      const msg = e.data;
      if (msg.type === 'config_saved') {
        document.getElementById('setup').innerHTML = '<p>✅ Configuration saved. The chat UI will appear in the next build.</p>';
      }
    });
  </script>
</body>
</html>`;
  }

  private async handleMessage(msg: { type: string; [key: string]: unknown }): Promise<void> {
    if (msg.type === "save_config") {
      const { model, baseUrl, apiKey } = msg as unknown as { model: string; baseUrl: string; apiKey: string };
      await vscode.workspace.getConfiguration("warpcode").update("model", model, vscode.ConfigurationTarget.Global);
      await vscode.workspace.getConfiguration("warpcode").update("baseUrl", baseUrl, vscode.ConfigurationTarget.Global);
      await this.secrets.store("warpcode.apiKey", apiKey);
      await this.view?.webview.postMessage({ type: "config_saved" });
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
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}
