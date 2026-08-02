"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/entrypoints/vscode/extension.ts
var extension_exports = {};
__export(extension_exports, {
  activate: () => activate,
  deactivate: () => deactivate
});
module.exports = __toCommonJS(extension_exports);
var vscode2 = __toESM(require("vscode"), 1);

// src/entrypoints/vscode/webview/provider.ts
var vscode = __toESM(require("vscode"), 1);
var DEV_SERVER_URL = "http://localhost:5173";
var WarpcodeViewProvider = class {
  constructor(extensionUri, secrets) {
    this.extensionUri = extensionUri;
    this.secrets = secrets;
  }
  extensionUri;
  secrets;
  view;
  host;
  async resolveWebviewView(webviewView, _context, _token) {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri]
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((msg) => {
      void this.handleMessage(msg);
    });
    webviewView.onDidDispose(() => {
      this.host?.dispose();
      this.host = void 0;
    });
  }
  getHtml(webview) {
    const nonce = getNonce();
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
        document.getElementById('setup').innerHTML = '<p>\u2705 Configuration saved. The chat UI will appear in the next build.</p>';
      }
    });
  </script>
</body>
</html>`;
  }
  async handleMessage(msg) {
    if (msg.type === "save_config") {
      const { model, baseUrl, apiKey } = msg;
      await vscode.workspace.getConfiguration("warpcode").update("model", model, vscode.ConfigurationTarget.Global);
      await vscode.workspace.getConfiguration("warpcode").update("baseUrl", baseUrl, vscode.ConfigurationTarget.Global);
      await this.secrets.store("warpcode.apiKey", apiKey);
      await this.view?.webview.postMessage({ type: "config_saved" });
    }
  }
  async reload() {
    if (this.view) {
      this.view.webview.html = this.getHtml(this.view.webview);
    }
  }
  dispose() {
    this.host?.dispose();
    this.host = void 0;
  }
};
function getNonce() {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

// src/entrypoints/vscode/extension.ts
var provider;
function activate(context) {
  provider = new WarpcodeViewProvider(context.extensionUri, context.secrets);
  context.subscriptions.push(
    vscode2.window.registerWebviewViewProvider(
      "warpcode.chatView",
      provider,
      { webviewOptions: { retainContextWhenHidden: true } }
    )
  );
  context.subscriptions.push(
    vscode2.commands.registerCommand("warpcode.openChat", async () => {
      await vscode2.commands.executeCommand("workbench.view.extension.warpcode-sidebar");
    })
  );
  context.subscriptions.push(
    vscode2.commands.registerCommand("warpcode.reload", async () => {
      await provider?.reload();
    })
  );
}
function deactivate() {
  provider?.dispose();
  provider = void 0;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  activate,
  deactivate
});
//# sourceMappingURL=extension.js.map
