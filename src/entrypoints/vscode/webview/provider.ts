/**
 * WebviewViewProvider for the Warpcode sidebar.
 *
 * Serves the chat UI HTML, relays messages between the webview and the
 * runtime host, and opens files in the editor on request.
 */

import * as vscode from "vscode";
import {
  listSessions,
  deleteSession,
  renameSession,
  clearAllSessions,
} from "../../../runtime/index.js";
import { ensureEnv, readConfig, writeConfig, getConfigPath } from "../config.js";
import { readDefaultPermissionMode } from "../default-mode.js";
import { readUiSettings, writeUiSettings } from "../ui-settings.js";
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

    // 注意：不再在这里主动 postMessage initial_state。
    // 改为 webview 加载完成后发送 webview_ready，我们再回发 initial_state。
    // 这样 Cmd+R 重载 webview 后，页面会重新拉取初始数据，CSS 变量等设置不会丢失。
    //
    // 不在这里主动启动 runtime——改为用户首次发消息时懒加载，
    // 这样未配置的用户打开侧边栏不会立刻报错。
  }

  /**
   * 把初始状态（版本号、UI 设置）发给 webview。
   * webview 每次加载完成（包括 Cmd+R 重载）都会请求一次。
   */
  private sendInitialState(): void {
    const version = vscode.extensions.getExtension("rushwola.warpcode")?.packageJSON?.version ?? "";
    const uiSettings = readUiSettings(this.context);
    // runtime 还没启动（懒加载），同步读一次项目默认 mode，让输入框上方的
    // mode 选择器在首屏就渲染出来，而不是等第一条消息后才出现。
    const cwd = this.getCwd();
    const mode = readDefaultPermissionMode(cwd);
    void this.view?.webview.postMessage({
      type: "initial_state",
      version,
      uiSettings,
      mode,
    } satisfies HostToWebviewMessage);
  }

  /**
   * 计算当前工作目录。
   *
   * 优先用 workspace 根目录；没有打开文件夹时用 globalStorageUri 兜底。
   * 决不使用 process.cwd()——扩展宿主里通常是 "/" 只读。
   */
  private getCwd(): string {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    const workspaceRoot = workspaceFolders?.[0]?.uri.fsPath;
    if (workspaceRoot && workspaceRoot !== "/") return workspaceRoot;
    return this.context.globalStorageUri.fsPath;
  }

  /**
   * 确保 globalStorage 目录存在（首次运行时可能不存在）。
   */
  private async ensureGlobalStorage(): Promise<void> {
    try {
      await vscode.workspace.fs.createDirectory(this.context.globalStorageUri);
    } catch (err) {
      error("failed to create globalStorage", err);
    }
  }

  /**
   * Lazily create and start the runtime host.
   *
   * @param options.resumeSessionId - 如果传了，恢复指定会话；否则新建会话
   * @param options.sessionName - 新会话的名称（可选）
   */
  async startRuntime(options?: {
    resumeSessionId?: string;
    sessionName?: string;
  }): Promise<void> {
    if (this.host) return;
    const ok = await ensureEnv();
    if (!ok) {
      this.view?.webview.postMessage({ type: "runtime_failed", error: "Missing configuration." } satisfies HostToWebviewMessage);
      return;
    }

    const cwd = this.getCwd();
    log("startRuntime:", {
      cwd,
      resumeSessionId: options?.resumeSessionId,
      sessionName: options?.sessionName,
    });
    await this.ensureGlobalStorage();

    // Set up a PseudoTerminal that tees bash output into the VSCode Terminal
    // panel. The BashPseudoTerminal constructor also wraps getShellProvider()
    // so bash tool commands are visible as they run.
    this.bashPty = new BashPseudoTerminal(cwd);
    this.bashTerminal = vscode.window.createTerminal({
      name: "Warpcode",
      pty: this.bashPty,
    });

    this.host = new VscodeRuntimeHost(
      cwd,
      (msg) => {
        this.view?.webview.postMessage(msg);
      },
      {
        resumeSessionId: options?.resumeSessionId,
        sessionName: options?.sessionName,
      },
    );
    this.host.ensureStarted().catch((err) => {
      // runtime_failed is already posted inside ensureStarted; log for debug
      error("runtime start failed", err);
    });
  }

  private async handleMessage(msg: WebviewToHostMessage): Promise<void> {
    switch (msg.type) {
      case "webview_ready": {
        // webview 加载完成（包括 Cmd+R 重载），回发初始状态
        this.sendInitialState();
        return;
      }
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
      case "list_sessions": {
        const cwd = this.getCwd();
        const sessions = await listSessions({ cwd });
        await this.view?.webview.postMessage({
          type: "session_list",
          sessions,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "new_session": {
        // dispose 当前 runtime，下次发消息时自动创建新会话
        if (this.host) {
          this.host.dispose();
          this.host = undefined;
          this.bashTerminal?.dispose();
          this.bashTerminal = undefined;
          this.bashPty = undefined;
        }
        // 不在这里立即创建，等用户发第一条消息时再懒加载
        await this.view?.webview.postMessage({
          type: "session_switched",
          sessionId: "",
          name: null,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "resume_session": {
        // dispose 当前 runtime
        if (this.host) {
          this.host.dispose();
          this.host = undefined;
          this.bashTerminal?.dispose();
          this.bashTerminal = undefined;
          this.bashPty = undefined;
        }
        // 立即启动恢复指定会话
        await this.startRuntime({ resumeSessionId: msg.sessionId });
        return;
      }
      case "rename_session": {
        const cwd = this.getCwd();
        await renameSession(msg.sessionId, msg.name, { cwd });
        // 如果重命名的是当前会话，通知 webview 更新标题
        if (this.host && this.host.getSessionId() === msg.sessionId) {
          await this.view?.webview.postMessage({
            type: "session_renamed",
            name: msg.name?.trim() || null,
          } satisfies HostToWebviewMessage);
        }
        // 重命名后刷新列表
        const sessions = await listSessions({ cwd });
        await this.view?.webview.postMessage({
          type: "session_list",
          sessions,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "delete_session": {
        const cwd = this.getCwd();
        const wasCurrent =
          this.host && this.host.getSessionId() === msg.sessionId;
        await deleteSession(msg.sessionId, { cwd });
        // 如果删的是当前会话，dispose 掉，让用户下次发消息时新建
        if (wasCurrent && this.host) {
          this.host.dispose();
          this.host = undefined;
          this.bashTerminal?.dispose();
          this.bashTerminal = undefined;
          this.bashPty = undefined;
          await this.view?.webview.postMessage({
            type: "error",
            message: "当前会话已被删除。发送新消息将创建新会话。",
          } satisfies HostToWebviewMessage);
        }
        // 刷新列表
        const sessions = await listSessions({ cwd });
        await this.view?.webview.postMessage({
          type: "session_list",
          sessions,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "clear_sessions": {
        const cwd = this.getCwd();
        // dispose 当前 runtime
        if (this.host) {
          this.host.dispose();
          this.host = undefined;
          this.bashTerminal?.dispose();
          this.bashTerminal = undefined;
          this.bashPty = undefined;
        }
        await clearAllSessions({ cwd });
        // 刷新列表（空）
        const sessions = await listSessions({ cwd });
        await this.view?.webview.postMessage({
          type: "session_list",
          sessions,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "get_ui_settings": {
        const settings = readUiSettings(this.context);
        await this.view?.webview.postMessage({
          type: "ui_settings_data",
          settings,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "save_ui_settings": {
        await writeUiSettings(this.context, msg.settings);
        const settings = readUiSettings(this.context);
        await this.view?.webview.postMessage({
          type: "ui_settings_data",
          settings,
        } satisfies HostToWebviewMessage);
        await this.view?.webview.postMessage({
          type: "ui_settings_saved",
        } satisfies HostToWebviewMessage);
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
    .msg { margin-bottom: 10px; line-height: 1.45; word-wrap: break-word; font-size: var(--chat-font-size, 13px); max-width: var(--msg-max-width, 100%); }
    /* 紧跟在 AI 消息后的工具卡片，和 AI 消息连成一组（去掉上间距、色条对齐） */
    .msg.assistant + .tool-card { margin-top: -6px; border-top-left-radius: 0; border-top-right-radius: 0; }
    .tool-card + .msg.assistant { margin-top: -6px; border-bottom-left-radius: 0; border-bottom-right-radius: 0; }
    /* 紧凑模式：减小消息间距和内边距 */
    .compact-mode .msg { margin-bottom: 4px; }
    .compact-mode .tool-card { padding: 4px 6px; margin: 2px 0; }
    /* 时间戳：每条消息前显示时间（通过 ::before 暂不实现数据注入，预留 class） */
    .msg.user { color: var(--vscode-foreground); padding: 4px 8px; }
    /* AI 消息：左侧主题色竖条 + 淡背景，和用户消息区分，与 tool-card 风格一致 */
    .msg.assistant { color: var(--vscode-foreground); background: var(--tool-bg); border-left: 2px solid var(--vscode-charts-blue); padding: 6px 10px; border-radius: 0 3px 3px 0; }
    .msg .role { font-weight: 600; margin-bottom: 2px; opacity: 0.8; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; display: flex; justify-content: space-between; align-items: center; }
    .msg-time { display: none; font-weight: 400; opacity: 0.5; text-transform: none; letter-spacing: 0; font-size: 10px; }
    .show-timestamps .msg-time { display: inline; }
    .msg pre { background: var(--tool-bg); padding: 8px; border-radius: 4px; overflow-x: auto; margin: 4px 0; font-family: var(--vscode-editor-font-family); font-size: 12px; }
    .msg code { font-family: var(--vscode-editor-font-family); font-size: 12px; }
    .tool-card { background: var(--tool-bg); border-left: 2px solid var(--vscode-charts-blue); padding: 6px 8px; border-radius: 3px; margin: 4px 0; font-size: 12px; }
    .tool-card.failed { border-left-color: var(--error); }
    .tool-name { font-weight: 600; }
    .tool-duration { opacity: 0.6; margin-left: 6px; }
    .perm { background: var(--tool-bg); border: 1px solid var(--vscode-inputValidation-warningBorder, orange); padding: 8px; border-radius: 4px; margin: 6px 0; }
    .perm button { margin-right: 6px; }
    .status { font-size: 11px; opacity: 0.7; padding: 4px 12px; border-top: 1px solid var(--border); }
    /* Todo 任务面板（固定在输入框上方） */
    .todo-panel { border-top: 1px solid var(--border); background: var(--tool-bg); font-size: 12px; }
    .todo-header { display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; background: transparent; color: var(--fg); border: 0; padding: 4px 12px; cursor: pointer; font-size: 11px; opacity: 0.85; border-radius: 0; }
    .todo-header:hover { background: var(--vscode-list-hoverBackground, rgba(255,255,255,0.05)); }
    .todo-chevron { font-size: 9px; width: 12px; display: inline-block; opacity: 0.7; }
    .todo-list { list-style: none; margin: 0; padding: 2px 12px 8px; display: flex; flex-direction: column; gap: 3px; }
    .todo-item { display: flex; align-items: flex-start; gap: 8px; line-height: 1.4; }
    .todo-icon { flex-shrink: 0; width: 14px; text-align: center; }
    .todo-icon-done { color: var(--vscode-charts-green, #4ec9b0); }
    .todo-icon-active { color: var(--vscode-charts-blue, #3794ff); }
    .todo-icon-pending { color: var(--info); }
    .todo-completed .todo-text { color: var(--info); text-decoration: line-through; }
    .todo-active .todo-text { color: var(--fg); font-weight: 500; }
    #input-area { border-top: 1px solid var(--border); padding: 8px; display: flex; flex-direction: column; gap: 6px; }
    textarea { width: 100%; min-height: 44px; max-height: 160px; resize: vertical; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 6px 8px; border-radius: 3px; font-family: inherit; font-size: var(--input-font-size, 13px); }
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
    .settings-body { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 16px; }
    .settings-body input[type=text], .settings-body input[type=password], .settings-body input[type=number] { width: 100%; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 5px 8px; border-radius: 3px; font-size: 12px; }
    .settings-body select { width: 100%; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 5px 8px; border-radius: 3px; font-size: 12px; }
    /* 设置分组 */
    .setting-section { display: flex; flex-direction: column; gap: 8px; }
    .setting-section-head { display: flex; align-items: center; justify-content: space-between; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
    .setting-section-body { display: flex; flex-direction: column; gap: 8px; padding: 4px 0; }
    .setting-label { font-size: 11px; opacity: 0.8; display: block; }
    .setting-error { color: var(--error); margin: 0; font-size: 12px; }
    .setting-note { margin: 4px 0 0; font-size: 11px; opacity: 0.6; line-height: 1.5; word-break: break-all; }
    .setting-saved { color: var(--vscode-charts-green, #4ec9b0); font-size: 12px; }
    .code-inline { font-family: var(--vscode-editor-font-family); background: var(--tool-bg); padding: 1px 4px; border-radius: 2px; font-size: 11px; }
    .setting-row { display: flex; flex-direction: column; gap: 4px; }
    .setting-slider-row { display: flex; align-items: center; gap: 8px; }
    .setting-number { width: 56px !important; text-align: right; flex-shrink: 0; }
    .setting-unit { font-size: 11px; opacity: 0.6; width: 24px; flex-shrink: 0; }
    .setting-slider { flex: 1; min-width: 0; accent-color: var(--vscode-button-background); }
    .setting-checkbox { flex-direction: row !important; align-items: center; gap: 8px; cursor: pointer; }
    .setting-checkbox input { width: auto !important; margin: 0; }
    /* 会话列表 */
    .session-list { flex: 1; overflow-y: auto; }
    .session-item { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--border); }
    .session-item:hover { background: var(--vscode-list-hoverBackground, rgba(255,255,255,0.05)); }
    .session-item.editing { gap: 4px; }
    .session-item.confirm-delete { flex-direction: column; align-items: flex-start; gap: 6px; }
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
