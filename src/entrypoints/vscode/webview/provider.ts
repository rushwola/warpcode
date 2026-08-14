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
  getEffectiveConfig,
  globalConfigPath,
  initConfigTemplate,
  listProviders,
  listSelectableModels,
  projectConfigPath,
  readConfigText,
  readRawModel,
  setCredential as saveCredential,
  unsetCredential as removeCredential,
  updateConfigField,
  validateConfigText,
  writeConfigText,
  isModelConfigured,
  type ResolvedConfig,
} from "../../../runtime/index.js";
import { readDefaultPermissionMode } from "../default-mode.js";
import { readUiSettings, writeUiSettings } from "../ui-settings.js";
import { BashPseudoTerminal } from "../bash-pty.js";
import { log, error } from "../logger.js";
import {
  VscodeRuntimeHost,
  type HostToWebviewMessage,
  type WebviewToHostMessage,
} from "./runtime-host.js";
import type { PermissionMode } from "../../../runtime/types.js";

export class WarpcodeViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private host: VscodeRuntimeHost | undefined;
  private bashTerminal: vscode.Terminal | undefined;
  private bashPty: BashPseudoTerminal | undefined;
  /**
   * runtime 尚未启动时，用户在选择器里预选的模型/权限模式。
   *
   * 切换模型/权限不应只为记住一个选择就拉起整个 runtime（那会建会话、建 bash 终端、
   * 跑 bootstrap）。这些值先存在这里，等用户真正发第一条消息（startRuntime）时再灌进
   * 新建的 runtime，使其成为初始模型/模式。resume 已有会话时不使用（以历史记录为准）。
   */
  private pendingModelRef: string | undefined;
  private pendingPermissionMode: PermissionMode | undefined;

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
    // mode 选择器在首屏就渲染出来，而不是等第一条消息后才出现。若用户在启动前
    // 已预选过权限模式（pending），重载后仍以预选值为准，保持视觉一致。
    const cwd = this.getCwd();
    const mode = this.pendingPermissionMode ?? readDefaultPermissionMode(cwd);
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
    const cwd = this.getCwd();
    // resume 已有会话时，以 session log 还原的模型/权限为准，丢弃启动前的预选值。
    if (options?.resumeSessionId) {
      this.pendingModelRef = undefined;
      this.pendingPermissionMode = undefined;
    }
    // v0.21：配置就绪检查经 facade（model 已设 + 主 provider 有凭证）。
    // 不再向 process.env 灌 .env；createRuntime 内部自己 loadConfig。
    if (!isModelConfigured(cwd)) {
      this.view?.webview.postMessage({
        type: "runtime_failed",
        error: "Model is not configured. Open Settings to choose a model and add a provider key.",
      } satisfies HostToWebviewMessage);
      return;
    }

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
        // 把启动前预选的模型/权限模式灌进新 runtime（仅新会话；resume 上面已清空）。
        initialModelRef: this.pendingModelRef,
        initialPermissionMode: this.pendingPermissionMode,
      },
    );
    // 已交给 host，宿主创建后清掉 provider 侧的副本。
    this.pendingModelRef = undefined;
    this.pendingPermissionMode = undefined;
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
      case "get_config_state": {
        const cwd = this.getCwd();
        let config: ResolvedConfig | undefined;
        let configError: string | undefined;
        try {
          config = getEffectiveConfig(cwd);
        } catch (err) {
          // 配置文件存在但非法：仍回发一个未就绪状态，并把错误带到设置页展示——
          // 用户正是来这里修配置的，不能因为配置坏掉就让整个设置页空白。
          configError = err instanceof Error ? err.message : String(err);
          log("getEffectiveConfig failed:", configError);
        }
        const providers = listProviders(cwd);
        // 把 loadConfig 的错误随 config_state 一起带回，而不是发独立的 config_error——
        // 后者语义是"刚才那次写操作失败了"，会让当前所在 tab（可能是 Credentials）误以为
        // 是自己的操作出错。加载错误是项目配置的状态，由各 tab 自行决定如何展示：
        // Project config tab 红色提示（那里能修），Credentials tab 只做弱化提示（凭证操作不依赖它）。
        await this.view?.webview.postMessage({
          type: "config_state",
          // loadConfig 失败时 config 为 undefined；从容错读取里把文件里的 model 字符串取回，
          // 让 Simple 模式输入框仍能显示那个坏值并在原地修改，而不是变空让人只能去磁盘删。
          model: config?.model ?? readRawModel(cwd),
          configured: isModelConfigured(cwd),
          providers,
          // 模型下拉选项：catalog + jsonc 声明 + 当前默认模型。loadConfig 失败时为空，
          // 设置页负责引导修复；chat 头部选择器在配置坏掉时本就不可用。
          models: listSelectableModels(cwd),
          features: config?.features ?? {
            memory: true, todo: true, hooks: true, projectInstructions: true, webSearch: false,
          },
          projectConfigPath: projectConfigPath(cwd),
          globalConfigPath: globalConfigPath(),
          configError,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "set_credential": {
        try {
          saveCredential(msg.id, msg.key);
          await this.view?.webview.postMessage({ type: "config_saved" } satisfies HostToWebviewMessage);
          // 凭证在 provider 构造时读入，改 key 必须重建 runtime 才生效（与写 jsonc 一致，不热重载）。
          this.disposeRuntime();
        } catch (err) {
          await this.view?.webview.postMessage({
            type: "config_error",
            message: err instanceof Error ? err.message : String(err),
          } satisfies HostToWebviewMessage);
        }
        return;
      }
      case "unset_credential": {
        removeCredential(msg.id);
        await this.view?.webview.postMessage({ type: "config_saved" } satisfies HostToWebviewMessage);
        this.disposeRuntime();
        return;
      }
      case "read_raw_config": {
        const cwd = this.getCwd();
        const text = readConfigText(cwd, msg.scope);
        const path = msg.scope === "global" ? globalConfigPath() : projectConfigPath(cwd);
        await this.view?.webview.postMessage({
          type: "raw_config",
          scope: msg.scope,
          text,
          path,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "write_raw_config": {
        try {
          const cwd = this.getCwd();
          writeConfigText(cwd, msg.scope, msg.text);
          await this.view?.webview.postMessage({ type: "config_saved" } satisfies HostToWebviewMessage);
          this.disposeRuntime();
        } catch (err) {
          const e = err as { message?: string; hint?: string };
          await this.view?.webview.postMessage({
            type: "config_error",
            message: e?.message ?? String(err),
            hint: e?.hint,
          } satisfies HostToWebviewMessage);
        }
        return;
      }
      case "update_config_field": {
        try {
          const cwd = this.getCwd();
          updateConfigField(cwd, msg.scope, msg.path, msg.value);
          await this.view?.webview.postMessage({ type: "config_saved" } satisfies HostToWebviewMessage);
          this.disposeRuntime();
        } catch (err) {
          const e = err as { message?: string; hint?: string };
          await this.view?.webview.postMessage({
            type: "config_error",
            message: e?.message ?? String(err),
            hint: e?.hint,
          } satisfies HostToWebviewMessage);
        }
        return;
      }
      case "validate_config": {
        const errors = validateConfigText(msg.text);
        await this.view?.webview.postMessage({
          type: "config_validation",
          errors,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "init_config": {
        try {
          const cwd = this.getCwd();
          initConfigTemplate(cwd, { global: msg.global, force: msg.force });
          await this.view?.webview.postMessage({ type: "config_saved" } satisfies HostToWebviewMessage);
        } catch (err) {
          await this.view?.webview.postMessage({
            type: "config_error",
            message: err instanceof Error ? err.message : String(err),
          } satisfies HostToWebviewMessage);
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
      case "set_model": {
        // v0.21：会话级模型切换。runtime 已启动时让活 runtime 实时切（下一轮生效）；
        // runtime 还没启动时**不要**为此拉起整个 runtime——那会建会话、建 bash 终端、
        // 跑全套 bootstrap，而用户此刻只是想挑个模型。改为存成 pending 预选值，等用户
        // 真正发第一条消息启动 runtime 时再灌进去，并乐观回推一条 model_changed 让
        // 选择器立即反映选择。persist=true（"设为默认"）只写字段，不依赖 runtime。
        try {
          if (this.host) {
            // 先 setModel：它经 resolveModelRef 校验（未知 provider / 缺凭证会抛错），
            // 校验失败时绝不落盘，避免把非法 ref 写进 jsonc。
            this.host.setModel(msg.ref, msg.persist ? "persisted" : "user_command");
            if (msg.persist) {
              updateConfigField(this.getCwd(), "project", ["model"], msg.ref);
            }
            return;
          }
          // runtime 未启动：轻量校验候选是否存在且有凭证（不 bootstrap）。
          const option = listSelectableModels(this.getCwd()).find((m) => m.ref === msg.ref);
          if (!option) {
            throw new Error(`Unknown model reference "${msg.ref}".`);
          }
          if (!option.hasCredential) {
            throw new Error(`No credential for provider "${option.providerId}".`, {
              cause: { hint: `Set its API key via the VSCode settings page or warpcode config set-key ${option.providerId}.` },
            } as ErrorOptions);
          }
          if (msg.persist) {
            updateConfigField(this.getCwd(), "project", ["model"], msg.ref);
          }
          this.pendingModelRef = msg.ref;
          // 乐观回推，UI 立即高亮所选模型；真正落地在首次启动 runtime 时。
          await this.view?.webview.postMessage({
            type: "model_changed",
            model: {
              ref: option.ref,
              providerId: option.providerId,
              modelId: option.modelId,
              upstreamModelId: option.upstreamModelId,
            },
          } satisfies HostToWebviewMessage);
        } catch (err) {
          const e = err as { message?: string; hint?: string; cause?: { hint?: string } };
          const hint = e?.hint ?? e?.cause?.hint;
          await this.view?.webview.postMessage({
            type: "error",
            message: hint ? `${e.message ?? String(err)}\n${hint}` : (e?.message ?? String(err)),
          } satisfies HostToWebviewMessage);
        }
        return;
      }
      case "set_mode": {
        // 权限模式切换：runtime 未启动时同样只记 pending，不拉起 runtime。
        if (this.host) {
          this.host.setMode(msg.mode, "user_command");
          return;
        }
        this.pendingPermissionMode = msg.mode;
        await this.view?.webview.postMessage({
          type: "mode_changed",
          mode: msg.mode,
        } satisfies HostToWebviewMessage);
        return;
      }
      case "send_message":
      case "permission_response":
      case "cancel":
      case "clear": {
        // 真正发消息才懒加载 runtime（此时才建会话/终端，是合理时机）。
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
        // 新会话从配置默认开始：丢弃任何启动前预选的模型/权限模式。
        this.pendingModelRef = undefined;
        this.pendingPermissionMode = undefined;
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

  /**
   * 销毁当前 runtime + bash 终端，使下一条消息以最新配置重建 runtime。
   * v0.21：写配置后不热重载，统一靠 dispose 重建生效。
   */
  private disposeRuntime(): void {
    if (this.host) {
      this.host.dispose();
      this.host = undefined;
    }
    this.bashTerminal?.dispose();
    this.bashTerminal = undefined;
    this.bashPty = undefined;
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
    /* v0.21 底部 composer 控制条：模型选择（左）+ 权限模式（右）。space-between 让两组
       各贴一侧，模型选择器不再 flex:1 撑满整行。 */
    .composer-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .model-selector { display: flex; align-items: center; gap: 4px; min-width: 0; }
    .model-icon { font-size: 13px; line-height: 1; }
    /* 下拉宽度按内容自适应，但用 max-width 封顶：长模型名在收起态截断显示省略号，
       展开的 option 列表由浏览器/OS 自行决定宽度，不受此约束。 */
    .model-select { max-width: 26ch; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 3px 6px; border-radius: 3px; font-size: 11px; }
    .model-star { background: transparent; border: 1px solid var(--border); color: var(--fg); padding: 2px 6px; border-radius: 3px; font-size: 12px; line-height: 1; }
    .model-star:hover:not(:disabled) { background: var(--vscode-list-hoverBackground, rgba(255,255,255,0.05)); }
    .model-star:disabled { opacity: 0.4; cursor: default; }
    .perm-field { display: flex; align-items: center; gap: 4px; font-size: 11px; opacity: 0.85; white-space: nowrap; }
    .perm-field select { background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 2px 4px; border-radius: 3px; font-size: 11px; }
    .input-row { display: flex; gap: 6px; align-items: flex-end; }
    .composer-status { font-size: 11px; opacity: 0.6; }
    /* 欢迎消息 */
    .welcome { padding: 8px 4px; }
    /* 设置页 */
    .settings-page { display: flex; flex-direction: column; height: 100vh; }
    .settings-header { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-bottom: 1px solid var(--border); }
    .settings-tabs { display: flex; gap: 0; border-bottom: 1px solid var(--border); }
    .settings-tabs .tab { border-radius: 0; background: transparent; color: var(--fg); padding: 6px 14px; font-size: 12px; }
    .settings-tabs .tab.active { border-bottom: 2px solid var(--btn-bg); background: transparent; }
    .settings-body { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 16px; }
    /* v0.21 设置页：provider 行、凭证状态、JSONC 编辑器 */
    .current-model { display: flex; align-items: center; gap: 6px; font-size: 12px; }
    .badge { font-size: 10px; padding: 1px 6px; border-radius: 8px; text-transform: uppercase; letter-spacing: 0.03em; }
    .badge.ok { background: var(--vscode-charts-green, #4ec9b033); color: var(--vscode-charts-green, #4ec9b0); }
    .badge.warn { background: var(--vscode-inputValidation-warningBorder, orange); color: var(--fg); }
    .badge.subtle { opacity: 0.6; background: var(--tool-bg); }
    .provider-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--border); }
    .provider-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .provider-name { font-size: 12px; }
    .cred-ok { color: var(--vscode-charts-green, #4ec9b0); font-size: 11px; }
    .cred-missing { color: var(--error); font-size: 11px; }
    .cred-subtle { color: var(--vscode-descriptionForeground, #888); font-size: 11px; }
    .provider-edit { display: flex; gap: 4px; align-items: center; flex: 1; justify-content: flex-end; min-width: 0; }
    .provider-edit input.key-input { flex: 1; min-width: 240px; max-width: 480px; width: 100%; }
    .provider-actions { display: flex; gap: 4px; flex-shrink: 0; }
    .add-provider-btn { margin-top: 12px; }
    .add-provider { margin-top: 12px; padding: 12px; border: 1px solid var(--input-border); border-radius: 4px; display: flex; flex-direction: column; gap: 4px; background: var(--tool-bg); }
    .add-provider .setting-label { font-size: 11px; margin-top: 6px; }
    .add-provider .setting-label:first-child { margin-top: 0; }
    .add-input { width: 100%; box-sizing: border-box; }
    .add-actions { display: flex; gap: 6px; margin-top: 8px; }
    .mode-toggle { display: flex; gap: 4px; }
    .jsonc-editor { width: 100%; min-height: 240px; font-family: var(--vscode-editor-font-family); font-size: 12px; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); border-radius: 3px; padding: 8px; resize: vertical; }
    .validation-errors { list-style: none; margin: 0; padding: 6px 8px; background: var(--vscode-inputValidation-errorBackground, rgba(255,0,0,0.1)); border: 1px solid var(--error); border-radius: 3px; font-size: 11px; }
    .validation-errors li { margin: 2px 0; }
    .empty-config { padding: 12px; text-align: center; font-size: 12px; opacity: 0.8; }
    .not-configured-card { margin: 8px 12px; padding: 12px; border: 1px solid var(--vscode-inputValidation-warningBorder, orange); border-radius: 4px; background: var(--tool-bg); font-size: 12px; }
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
    /* v0.21：Project config tab 的 provider 列表/分区标题/模型选择行 */
    .section-label { margin-top: 16px; margin-bottom: 4px; font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.85; }
    .provider-config-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--border); }
    .provider-url { font-size: 11px; opacity: 0.6; word-break: break-all; font-family: var(--vscode-editor-font-family); }
    .model-row { display: flex; gap: 6px; align-items: center; }
    .model-row input { flex: 1; min-width: 0; }
    .link-btn { background: none; border: none; color: var(--vscode-textLink-foreground, #3794ff); cursor: pointer; padding: 0; font-size: inherit; text-decoration: underline; font-family: inherit; }
    /* loadConfig 失败的提示：Project config tab 里是错误（能在此修复），Credentials tab 里是弱化警告（凭证操作不受影响） */
    .config-error-banner { margin: 8px 0; padding: 8px 10px; background: var(--vscode-inputValidation-errorBackground, rgba(255,0,0,0.1)); border: 1px solid var(--error); border-radius: 3px; font-size: 12px; }
    .config-warn-banner { margin: 8px 0; padding: 8px 10px; background: var(--vscode-inputValidation-warningBackground, rgba(255,165,0,0.1)); border: 1px solid var(--vscode-inputValidation-warningBorder, orange); border-radius: 3px; font-size: 11px; opacity: 0.9; line-height: 1.5; }
    /* 只读展示字段（如固定的 api 协议）：可选中文本但不可编辑，视觉上弱化 */
    .readonly-input { opacity: 0.7; cursor: default; color: var(--vscode-descriptionForeground, #888); }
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
