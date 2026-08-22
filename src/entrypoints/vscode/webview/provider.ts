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
  listMcpServerConfigs,
  createMcpService,
  type McpService,
  createLspService,
  type LspService,
  createProjectNavigationService,
  createReferenceNavigationService,
  type ProjectNavigationService,
  type ReferenceNavigationService,
  type ResolvedConfig,
  type ResolvedReference,
} from "../../../runtime/index.js";
import { readDefaultPermissionMode } from "../default-mode.js";
import { readUiSettings, writeUiSettings } from "../ui-settings.js";
import { BashPseudoTerminal } from "../bash-pty.js";
import { VscodeUriCallbackReceiver, VscodeBrowserOpener } from "../oauth-uri-handler.js";
import { WorkspaceActivityTracker } from "../workspace-activity.js";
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
   * v1.0 MCP：进程级 OAuth 回调接收器（registerUriHandler）+ 浏览器打开器。
   * 在 provider 构造时创建一次，随扩展生命周期 dispose；跨 runtime 重建复用，
   * 避免重复注册 UriHandler。注入到每个新建的 VscodeRuntimeHost → createRuntime。
   */
  private readonly oauthReceiver: VscodeUriCallbackReceiver;
  private readonly browserOpener: VscodeBrowserOpener;
  /**
   * v1.0 MCP 常驻服务：扩展激活后（首次解析到 cwd 时）创建并 start，连接所有
   * 受信+启用 server，生命周期与扩展一致、跨 runtime/会话重建复用。**不依赖 model**，
   * 故未配置模型也能连接/OAuth；MCP 面板与管理操作直接走它，不再为管 MCP 而拉起 runtime。
   * 只有真正 send_message 建 runtime 时才把同一个服务透传给 createRuntime 去 attach。
   */
  private mcpService: McpService | undefined;
  /** mcpService.subscribe 返回的取消订阅句柄，dispose 时调用。 */
  private mcpUnsubscribe: (() => void) | undefined;
  /** 防止并发 ensureMcpService 重复建服务。 */
  private mcpServiceCreating: Promise<McpService> | undefined;
  /**
   * v1.1 LSP 常驻服务：扩展激活后创建并 start（只构造 manager，按文件懒启动 language
   * server），生命周期与扩展一致、跨 runtime/会话重建复用。**不依赖 model**。状态栏与
   * 诊断展示直接订阅它；createRuntime 时把同一个服务透传给 runtime 去注册 `lsp` 工具。
   */
  private lspService: LspService | undefined;
  /** lspService.subscribe 返回的取消订阅句柄，dispose 时调用。 */
  private lspUnsubscribe: (() => void) | undefined;
  /**
   * v1.1 LSP：右下角原生状态栏项，显示已被文件触发的活跃/失败 language server。
   * 未被任何文件触发的懒启动 server 不显示（避免一上来列 24 个）。点击弹 quick pick。
   */
  private lspStatusBar: vscode.StatusBarItem | undefined;
  /**
   * v1.1 LSP：持久输出面板（View → Output，选 "Warpcode LSP"）。完整记录每个 server 的
   * stderr 与状态迁移，启动失败时供用户查看/复制完整原因——状态栏 quick pick 里的错误
   * 是截断的，点错误项会 reveal 这个面板看全文。
   */
  private lspOutput: vscode.OutputChannel | undefined;
  /** lspService.subscribeLog 返回的取消订阅句柄。 */
  private lspLogUnsubscribe: (() => void) | undefined;
  /** 最近一次 LSP server 快照，状态栏 quick pick 点击时据此渲染。 */
  private lspSnapshot: import("../../../runtime/index.js").LspServerView[] = [];
  /**
   * v1.2 项目导航常驻服务：find_file 索引 / project_overview / workspace 诊断注入器的
   * 长生命周期所有者（生命周期与扩展一致，跨 runtime/会话重建复用；**不依赖 model**）。
   * createRuntime 时透传给 runtime 去注册三个工具；设置页切 features.projectIndex /
   * projectOverview / lspDiagnostics 后调 reloadFromConfig 热切换，不重建 runtime。
   */
  private projectNavigationService: ProjectNavigationService | undefined;
  /**
   * v1.2.1 PR 5：编辑器活动上下文追踪器（订阅 vscode 编辑器事件）。
   * 与 mcpService / lspService / projectNavigationService 不同——本对象不跨 runtime
   * 共享（每次会话都新建），但生命周期与 WarpcodeViewProvider 一致（dispose 时 dispose）。
   */
  private activityTracker: WorkspaceActivityTracker | undefined;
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
  ) {
    // OAuth URI handler 在扩展激活期间注册一次（registerUriHandler 是进程级单例）。
    this.oauthReceiver = new VscodeUriCallbackReceiver();
    this.context.subscriptions.push(this.oauthReceiver);
    this.browserOpener = new VscodeBrowserOpener();
    // v1.0 常驻化：扩展激活即连接受信+启用的 MCP server（无需等侧边栏打开、无需 model、
    // 不建 runtime/会话）。webview 随后就绪时，subscribe 会立即把当前快照推给面板。
    void this.ensureMcpService().catch((err) => {
      error("mcp service start failed", err);
    });
    // v1.1 LSP 常驻服务：构造 manager（按文件懒启动 language server，不立即 spawn）。
    // 订阅状态快照推给 webview 状态栏；与 MCP 一样不依赖 model、不建 runtime。
    this.ensureLspService().catch((err) => {
      error("lsp service start failed", err);
    });
  }

  /**
   * 懒创建并 start LSP 常驻服务（幂等）。
   *
   * createLspService 同步返回句柄，start() 只构造 manager（读配置、建路由表），
   * 真正 spawn 发生在首次按文件路由时。订阅状态变化 → postMessage `lsp_servers`。
   */
  private async ensureLspService(): Promise<LspService> {
    if (this.lspService) return this.lspService;
    const cwd = this.getCwd();
    await this.ensureGlobalStorage();
    const service = createLspService(cwd);
    // Output channel：完整 server 日志（stderr + 状态迁移）的持久落点。
    if (!this.lspOutput) {
      this.lspOutput = vscode.window.createOutputChannel("Warpcode LSP");
      this.context.subscriptions.push(this.lspOutput);
    }
    this.lspLogUnsubscribe = service.subscribeLog((line) => {
      this.lspOutput?.appendLine(line);
    });
    // 状态栏项：激活时创建一次（右下角），随快照更新文案/图标；没有活跃 server 时隐藏。
    if (!this.lspStatusBar) {
      this.lspStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
      this.lspStatusBar.command = {
        title: "Show LSP servers",
        command: "warpcode.showLspServers",
      };
      this.context.subscriptions.push(this.lspStatusBar);
    }
    this.lspUnsubscribe = service.subscribe((servers) => {
      this.lspSnapshot = servers;
      this.updateLspStatusBar(servers);
      void this.view?.webview.postMessage({
        type: "lsp_servers",
        servers,
      } satisfies HostToWebviewMessage);
    });
    await service.start();
    this.lspService = service;
    return service;
  }

  /**
   * 懒创建并 start 项目导航常驻服务（幂等、并发安全）。
   *
   * 与 MCP/LSP 同形态：只调 loadConfig（无需 model），按 features.projectIndex /
   * projectOverview / lspDiagnostics 三个开关启动子服务（find_file 索引首轮扫描 + 轮询、
   * overview 服务、诊断注入器）。无需 UI 订阅——工具投影发生在 runtime attach 时，
   * 设置页切开关走 reloadFromConfig 热生效。
   */
  private async ensureProjectNavigationService(): Promise<ProjectNavigationService> {
    if (this.projectNavigationService) return this.projectNavigationService;
    const cwd = this.getCwd();
    await this.ensureGlobalStorage();
    const service = createProjectNavigationService(cwd);
    await service.start();
    this.projectNavigationService = service;
    return service;
  }

  /**
   * v1.2.2：懒创建并 start reference 跨项目常驻服务（幂等、并发安全）。
   *
   * 与 projectNavigationService 同形态：扩展激活时构造、跨 runtime 复用、
   * close 时 detach。features.references=true 时启动；关闭时不启动，
   * addReference/removeReference 调用直接 no-op。
   */
  private referenceNavigationService: ReferenceNavigationService | undefined;
  /**
   * v1.2.2 (PR-6 bugfix)：确保 service.onChange 只订阅一次。
   * 否则每次 handleReferenceMessage 都会重复订阅 → 每次 state 变化推送 N 份 → webview
   * 收到重复 references_list 时 React 多渲染 + onChange 计数器越来越长（内存泄漏）。
   */
  private referenceChangeSubscribed = false;
  private async ensureReferenceNavigationService(): Promise<ReferenceNavigationService | undefined> {
    if (this.referenceNavigationService) return this.referenceNavigationService;
    const cwd = this.getCwd();
    const config = getEffectiveConfig(cwd);
    if (!config.features.references) return undefined;
    const service = createReferenceNavigationService(config.references, {
      cwd,
      shellPreference: config.runtime.shell,
    });
    await service.start();
    this.referenceNavigationService = service;
    return service;
  }

  /**
   * 根据最新快照刷新右下角状态栏：只显示已被文件触发（status=ready/starting/error
   * 且有 root 或处于 error）的 server，未启动的内置 server 不显示（spec §11.1）。
   */
  private updateLspStatusBar(servers: import("../../../runtime/index.js").LspServerView[]): void {
    if (!this.lspStatusBar) return;
    // "active" = 已 ready/starting（有 root 表示已按文件路由并启动）或 error（二进制缺失/崩溃）。
    // disabled（用户在设置里关闭的内置 server）只在设置页展示，不进状态栏。
    const active = servers.filter(
      (s) => s.status !== "disabled" && (s.status !== "starting" || s.root || s.error),
    );
    if (active.length === 0) {
      this.lspStatusBar.hide();
      return;
    }
    const failed = active.filter((s) => s.status === "error").length;
    const starting = active.filter((s) => s.status === "starting").length;
    const ready = active.filter((s) => s.status === "ready").length;
    // 文案：⎈ LSP  3✓ 1⏳ 0✗（任一失败用错误色）。图标用文本符号，避免引入 codicon 依赖。
    const parts: string[] = [];
    if (ready) parts.push(`${ready}✓`);
    if (starting) parts.push(`${starting}⏳`);
    if (failed) parts.push(`${failed}✗`);
    this.lspStatusBar.text = `⎈ LSP  ${parts.join(" ")}`;
    this.lspStatusBar.tooltip = active
      .map((s) => {
        const icon = s.status === "ready" ? "✓" : s.status === "error" ? "✗" : "⏳";
        const detail = s.status === "error" ? (s.error ?? "") : (s.progressTitle ?? s.status);
        return `${icon} ${s.name}${detail ? ` — ${detail}` : ""}`;
      })
      .join("\n");
    this.lspStatusBar.color = failed > 0 ? new vscode.ThemeColor("errorForeground") : undefined;
    this.lspStatusBar.show();
  }

  /**
   * 状态栏点击：弹 quick pick 列出所有已触发 server（名/扩展名/状态/installHint），
   * 底部一项"Configure in settings…"跳设置页（spec §11.1）。
   */
  async showLspQuickPick(): Promise<void> {
    const servers = this.lspSnapshot.filter(
      (s) => s.status !== "disabled" && (s.status !== "starting" || s.root || s.error),
    );
    if (servers.length === 0) {
      // 尚未有 server 被触发：仍允许用户进设置页查看/启用。
      const goSettings = "Configure in settings…";
      const pick = await vscode.window.showQuickPick([goSettings], {
        title: "LSP servers",
      });
      if (pick === goSettings) this.openSettings();
      return;
    }
    type Item = vscode.QuickPickItem & {
      isSettings?: boolean;
      installHint?: string;
      error?: string;
    };
    const items: Item[] = servers.map((s) => {
      const icon = s.status === "ready" ? "$(check) " : s.status === "error" ? "$(error) " : "$(sync~spin) ";
      // error 时：detail 里同时给出真实错误原因（含可能的 stderr 尾部）和安装引导，
      // 二者缺一不可——只有 installHint 会让用户不知道为什么需要装，只有 error 又
      // 不知道怎么解决。
      let detail: string;
      if (s.status === "error") {
        const lines: string[] = [];
        if (s.error) lines.push(s.error);
        if (s.installHint) lines.push(`Install: ${s.installHint}`);
        detail = lines.join("\n");
      } else {
        detail = s.progressTitle ?? (s.root ? `ready (${s.root})` : "starting…");
      }
      return {
        label: `${icon}${s.name}`,
        description: s.status,
        detail,
        installHint: s.installHint,
        error: s.error,
      };
    });
    // 始终提供"查看完整日志"入口：跳到持久 Output 面板看完整 stderr，而不是靠会消失的
    // 右下角 toast 或被截断的 quick pick detail。
    items.push({ label: "$(output) Show LSP logs…" });
    items.push({ label: "$(gear) Configure in settings…", isSettings: true });
    const pick = await vscode.window.showQuickPick(items, { title: "LSP servers" });
    if (!pick) return;
    if ((pick as { isSettings?: boolean }).isSettings) {
      this.openSettings();
      return;
    }
    // 其余情况（点失败 server 或"查看日志"）都 reveal 持久 Output 面板：完整 stderr、
    // 可滚动、可复制、不会像 toast 一样几秒后消失。
    if (pick.error) {
      // 同时把该 server 的错误（含安装引导）复制到剪贴板，方便贴去搜索/反馈。
      const full = [pick.error, pick.installHint ? `Install: ${pick.installHint}` : undefined]
        .filter(Boolean)
        .join("\n");
      await vscode.env.clipboard.writeText(full);
    }
    this.lspOutput?.show(true);
  }

  /** 切换 webview 到设置页（状态栏 quick pick 用）。 */
  private openSettings(): void {
    void vscode.commands.executeCommand("workbench.view.extension.warpcode-sidebar");
    void this.view?.webview.postMessage({
      type: "navigate",
      target: "settings",
    } satisfies HostToWebviewMessage);
  }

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
    // v1.2.1：同步快照当前活动编辑器状态，让 webview 首次渲染就有指示器。
    // activityTracker 可能在 runtime 启动前已建好（PR 5 提前订阅），取 current() 即可。
    const workspaceActivity = this.activityTracker?.current() ?? null;
    void this.view?.webview.postMessage({
      type: "initial_state",
      version,
      uiSettings,
      mode,
      workspaceActivity,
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
   * 懒创建并 start MCP 常驻服务（幂等、并发安全）。
   *
   * 只调 loadConfig（无需 model），未配置模型也能连接/OAuth。建完后订阅状态快照，
   * 每次变化都 postMessage `mcp_servers` 给 webview——即使没有 runtime 也能推真实状态。
   */
  private ensureMcpService(): Promise<McpService> {
    if (this.mcpService) return Promise.resolve(this.mcpService);
    if (this.mcpServiceCreating) return this.mcpServiceCreating;
    this.mcpServiceCreating = (async () => {
      const cwd = this.getCwd();
      await this.ensureGlobalStorage();
      const service = createMcpService(cwd, {
        oauthReceiver: this.oauthReceiver,
        browserOpener: this.browserOpener,
      });
      this.mcpUnsubscribe = service.subscribe((snapshot) => {
        void this.view?.webview.postMessage({
          type: "mcp_servers",
          servers: snapshot,
        } satisfies HostToWebviewMessage);
      });
      await service.start();
      this.mcpService = service;
      this.mcpServiceCreating = undefined;
      return service;
    })();
    return this.mcpServiceCreating;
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

    // v1.2.1 PR 5：构造 workspaceActivity 追踪器（订阅 vscode 编辑器事件）。
    // 不直接调 host.setWorkspaceActivity——而是注册一个 onChange 回调，
    // 订阅侧只推当前状态给 runtime；事件（onDidChangeActiveTextEditor 等）解析在
    // tracker 内部完成。每次状态变化都同步推给 host（host 内部确保 runtime 已是 ready）。
    if (!this.activityTracker) {
      this.activityTracker = new WorkspaceActivityTracker((activity) => {
        this.host?.setWorkspaceActivity(activity).catch((err) => {
          log("setWorkspaceActivity failed (will retry on next event)", err);
        });
      });
      // 把跟踪器的 disposable 推到 context.subscriptions，扩展 deactivate 时自动清理。
      // 与 mcpService / lspService 同生命周期管理方式（命令都注册到 context.subscriptions）。
      this.context.subscriptions.push(this.activityTracker.attach(this.context));
    }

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
        // v1.0 MCP：注入 VSCode 的 OAuth 回调（registerUriHandler）+ 系统浏览器打开器。
        hostServices: {
          oauthReceiver: this.oauthReceiver,
          browserOpener: this.browserOpener,
        },
        // v1.0 MCP：复用扩展级常驻服务——runtime 只 attach 自己的 ToolRegistry，
        // 不重连、不随 close 销毁。未创建时兜底建一个（与 webview_ready 路径幂等）。
        mcpService: this.mcpService ?? (await this.ensureMcpService()),
        // v1.1 LSP：复用扩展级常驻服务——runtime 用同一 manager 注册 lsp 工具与诊断回调。
        lspService: this.lspService ?? (await this.ensureLspService()),
        // v1.2 项目导航：复用扩展级常驻服务——runtime attach 三个 v1.2 工具并共享
        // find_file 索引 / overview / 诊断注入器；设置页切开关走 reloadFromConfig 热生效。
        projectNavigationService:
          this.projectNavigationService ?? (await this.ensureProjectNavigationService()),
        // v1.2.2 reference：复用扩展级常驻服务——runtime attach 后 ReferenceTab 可用；
        // features.references=false 时为 undefined（host 优雅降级）。
        referenceNavigationService:
          this.referenceNavigationService ?? (await this.ensureReferenceNavigationService()),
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
        // 同时懒拉起 MCP 常驻服务：连接受信 server、订阅状态推送给面板。
        // 不 await——面板先渲染，状态就绪后经 mcp_servers 增量到达（全程不建 runtime/会话）。
        void this.ensureMcpService().catch((err) => {
          error("mcp service start failed", err);
        });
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
            memory: true, todo: true, hooks: true, projectInstructions: true, webSearch: false, lsp: true,
            projectIndex: true, projectOverview: true, lspDiagnostics: true,
            references: false,
          },
          // 配置里声明的默认权限模式（内核已把 undefined 解析成 "default"）。
          permissionMode: config?.permissions.mode ?? "default",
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
          // 注意：不碰 mcpService——MCP 常驻连接跨重建保留。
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
          // 整段写回可能改了 model/provider/permissions 等需要重建 runtime 的字段：这里仍
          // dispose（下次发消息重建）。但不掐 MCP/LSP 常驻服务——它们各自 reload 热生效：
          // 已 attach 的活 runtime 会被 live 更新工具集；reload 发生在 dispose 之后时，
          // 新 runtime 下次 start 重新 attach 即拿到最新状态，二者皆正确。
          this.disposeRuntime();
          // 无法从原文判断是否动了 mcp 段：reloadFromConfig 内部 diff，未变即无操作，
          // 变了就热增删 server 而不影响其他连接。服务尚未建时无需处理（下次 start 读新配置）。
          await this.mcpService?.reloadFromConfig();
          // v1.1.1 LSP：整段写回可能动了 lsp.servers / features.lsp。reload 重建 manager
          // （按新配置建路由表、关闭旧 server 进程），并经 attach 机制 live 更新工具/prompt
          // （若 runtime 已被 dispose，则下次 start 重新 attach 拿到新状态）。
          if (this.lspService) await this.lspService.reloadFromConfig();
          // v1.2 项目导航：整段写回可能动了 features.projectIndex / projectOverview /
          // lspDiagnostics。reload 按新开关启停子服务并 live 更新工具/静态段（同样幂等）。
          if (this.projectNavigationService) await this.projectNavigationService.reloadFromConfig();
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
          // v1.0 常驻化：只写 mcp.* 时热增删 server（不掐连接、不重建 runtime）；
          // 其他字段（model/provider/permissions/...）仍需 dispose 重建 runtime 生效，
          // 但不碰 mcpService——已连的 MCP 连接跨重建保留，runtime 重新 attach 即可拿回工具。
          if (msg.path[0] === "mcp") {
            if (this.mcpService) await this.mcpService.reloadFromConfig();
          } else if (msg.path[0] === "lsp" || (msg.path[0] === "features" && msg.path[1] === "lsp")) {
            // v1.1.1 LSP：改 lsp.servers 或 features.lsp 总开关时，只重建常驻 manager
            // （关闭旧 server 进程、按新配置建路由表）。reloadFromConfig 内部经 attach 机制
            // live 地对活 runtime register/unregister `lsp` 工具、并经 onEnabledChanged
            // 触发静态 prompt 重建——无需 disposeRuntime，开关即时生效。per-server 开关只换
            // manager 实例，工具仍在，下一次惰性调用自然走到新配置。
            if (this.lspService) await this.lspService.reloadFromConfig();
          } else if (
            msg.path[0] === "features" &&
            (msg.path[1] === "projectIndex" || msg.path[1] === "projectOverview" || msg.path[1] === "lspDiagnostics")
          ) {
            // v1.2 项目导航：三个 feature 开关热切换（无需 disposeRuntime）。reloadFromConfig
            // 按新开关启停子服务（索引轮询 / overview）、对活 runtime 的附件 live 地
            // register/unregister find_file / project_overview / lsp_diagnostics，并经
            // onToolsChanged 触发静态 prompt 重建（priority=60 全貌段 / 教育段跟上）。
            if (this.projectNavigationService) await this.projectNavigationService.reloadFromConfig();
          } else {
            this.disposeRuntime();
          }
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
      case "show_lsp_status": {
        // 面板底部 LSP 指示器点击：确保常驻服务就绪后弹原生 quick pick。
        if (!this.lspService) await this.ensureLspService();
        await this.showLspQuickPick();
        return;
      }
      case "copy_text": {
        // 安装命令复制按钮：host 写剪贴板，比 webview 的 navigator.clipboard 更可靠。
        await vscode.env.clipboard.writeText(msg.text);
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
      case "mcp_list": {
        // v1.0 常驻化：直接从常驻服务取真实快照（无 runtime 也可）。服务尚未建好时
        // 用纯配置视图兜底（极少见，只在激活瞬间）。
        if (this.mcpService) {
          await this.view?.webview.postMessage({
            type: "mcp_servers",
            servers: this.mcpService.list(),
          } satisfies HostToWebviewMessage);
          return;
        }
        const cwd = this.getCwd();
        let summaries: ReturnType<typeof listMcpServerConfigs> = [];
        try {
          summaries = listMcpServerConfigs(cwd);
        } catch (err) {
          log("listMcpServerConfigs failed:", err);
        }
        await this.view?.webview.postMessage({
          type: "mcp_servers",
          servers: summaries.map((s) => ({
            server: {
              id: s.id,
              normalizedName: s.id.replace(/[^a-zA-Z0-9_-]/g, "_"),
              transport: s.transport,
              // 服务尚未启动：用中性 "pending" 表示"已就绪、待连接"；ensureMcpService
              // 一旦完成会推真实 connecting/connected/... 状态覆盖它。
              status: !s.enabled
                ? (s.disabledReason === "denied" ? "denied" : "disabled")
                : s.trusted
                  ? "pending"
                  : "untrusted",
              endpoint: s.endpoint,
              source: s.source,
              toolCount: 0,
              oauth: false,
            },
            tools: [],
          })),
        } satisfies HostToWebviewMessage);
        return;
      }
      case "mcp_refresh": {
        // 用户主动刷新：重连 failed + 已连接 server（重新握手、重拉 tools/list），
        // 可恢复"connected 但 0 tools"之类的僵死连接。状态变化经 service.subscribe
        // 的 mcp_servers 推送回面板，徽标会先变 connecting 再回 connected。
        const service = this.mcpService ?? (await this.ensureMcpService());
        service.refreshAll();
        return;
      }
      case "mcp_connect": {
        const service = this.mcpService ?? (await this.ensureMcpService());
        await service.connect(msg.id);
        return;
      }
      case "mcp_disconnect": {
        const service = this.mcpService ?? (await this.ensureMcpService());
        await service.disconnect(msg.id);
        return;
      }
      case "mcp_enable": {
        const service = this.mcpService ?? (await this.ensureMcpService());
        await service.enable(msg.id);
        return;
      }
      case "mcp_disable": {
        const service = this.mcpService ?? (await this.ensureMcpService());
        await service.disable(msg.id);
        return;
      }
      case "mcp_trust": {
        const service = this.mcpService ?? (await this.ensureMcpService());
        await service.trust(msg.id, msg.scope);
        return;
      }
      case "mcp_deny": {
        const service = this.mcpService ?? (await this.ensureMcpService());
        await service.deny(msg.id);
        return;
      }
      case "mcp_authenticate": {
        // OAuth 授权全程在常驻服务上完成（无 runtime 也可：设置页可先授权 Linear）。
        const service = this.mcpService ?? (await this.ensureMcpService());
        try {
          const result = await service.authenticate(msg.id);
          await this.view?.webview.postMessage({
            type: "mcp_auth_started",
            serverId: msg.id,
            authUrl: result.authUrl,
          } satisfies HostToWebviewMessage);
        } catch (err) {
          await this.view?.webview.postMessage({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          } satisfies HostToWebviewMessage);
        }
        return;
      }
      case "mcp_elicitation_response": {
        // elicitation 只在模型调用 MCP 工具（runtime 在跑）时发生，respond 句柄由
        // runtime 侧持有，故仍转发给 host。无 runtime 时不存在待答表单，忽略即可。
        if (this.host) await this.host.send(msg);
        return;
      }
      case "find_file_search": {
        // v1.2.1 PR 7：@-提及补全由 webview 发起；走 host.send() 转发到
        // VscodeRuntimeHost.send() 的 case 处理（依赖 projectNavigationService）。
        // 无 host 时跳过（用户尚未发送过消息，runtime 懒加载未触发）。
        if (this.host) await this.host.send(msg);
        return;
      }
      case "references_list":
      case "references_add":
      case "references_remove":
      case "references_refresh": {
        // v1.2.2：reference 管理面**不依赖 runtime**——和 model 配置、session 状态都无关。
        // 历史上误把 dispatch 放在 VscodeRuntimeHost.send() 里，但 host 要等用户配了
        // model、发了第一条消息后才被创建（懒加载），导致 settings 页改 reference 配置
        // 时消息沉到 provider.handleMessage 的 switch 默认分支被 silently 丢弃。
        //
        // 直接用扩展级常驻服务即可：provider 持有 referenceNavigationService 引用，
        // 在 webview_ready 时已由 ensureReferenceNavigationService 懒起。无须走 host。
        await this.handleReferenceMessage(msg);
        return;
      }
      case "lsp_list": {
        // v1.1 LSP：从常驻服务取真实快照（无 runtime 也可）。服务尚未建好时兜底建一个。
        const service = this.lspService ?? (await this.ensureLspService());
        await this.view?.webview.postMessage({
          type: "lsp_servers",
          servers: service.list(),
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
   * v1.2.2 (PR-6 bugfix)：ReferenceTab/Add form 直接走扩展级 reference 服务，
   * **不**经过 VscodeRuntimeHost——runtime 要等用户配 model、发了第一条消息才创建。
   *
   * 原架构的 references_* 消息被 host.send() 兜底，但 user 可能在 settings 页改 reference
   * 时还没发过消息，导致 host 不存在、消息沉到 provider.handleMessage 的 switch 默认分支被
   * silently 丢弃；form 端等 3s 后报"保存超时"，且 warpcode.jsonc 实际从未被写入。
   *
   * 修复路径：ensure service → 直接调 service 方法；失败发 config_error 让 form 立刻看到原因。
   * 也订阅 service.onChange 把状态变更推回 webview，让 Add 成功后 refs 列表自动刷新。
   */
  private async handleReferenceMessage(msg: WebviewToHostMessage): Promise<void> {
    // ensureReferenceNavigationService 内部可能因 loadConfig 抛错（warpcode.jsonc 损坏），
    // 这种情况要让用户看到 config_error 而不是黑洞。
    let svc: ReferenceNavigationService | undefined;
    try {
      svc = await this.ensureReferenceNavigationService();
    } catch (err) {
      await this.view?.webview.postMessage({
        type: "config_error",
        message: `Failed to load reference service: ${err instanceof Error ? err.message : String(err)}`,
      } satisfies HostToWebviewMessage);
      return;
    }
    if (!svc) {
      // ensureReferenceNavigationService 内部已根据 features.references 守门——若关闭或
      // config 解析失败，返回 undefined；这里把"原因"透给用户，而不是 silently 失败。
      await this.view?.webview.postMessage({
        type: "config_error",
        message: "Reference service unavailable. Check the References toggle in Features, or fix warpcode.jsonc.",
      } satisfies HostToWebviewMessage);
      return;
    }

    // 只订阅一次：onChange 触发时 postReferences()。重复订阅会产生重复推送 + 内存泄漏。
    if (!this.referenceChangeSubscribed) {
      this.referenceChangeSubscribed = true;
      svc.onChange(() => this.postReferences());
    }

    try {
      switch (msg.type) {
        case "references_list":
          this.postReferences();
          return;
        case "references_add": {
          const payload = msg.payload as
            | { name: string; type: "local" | "git"; path?: string; url?: string; branch?: string; description?: string }
            | undefined;
          if (!payload || typeof payload.name !== "string") {
            throw new Error("invalid reference payload");
          }
          const resolved: ResolvedReference = payload.type === "local" && typeof payload.path === "string"
            ? {
                name: payload.name, type: "local", path: payload.path,
                description: payload.description ?? null, hidden: false,
              }
            : payload.type === "git" && typeof payload.url === "string"
              ? {
                  name: payload.name, type: "git", url: payload.url,
                  branch: payload.branch ?? "main",
                  description: payload.description ?? null, hidden: false,
                }
              : (() => { throw new Error("invalid reference payload"); })();
          await svc.addReference(resolved);
          // 防御性：onChange 链路理论上会触发 postReferences，但若链路意外中断，
          // 这里显式再推一次保证 webview 拿到最新状态（duplicate postMessage 是幂等的）。
          this.postReferences();
          return;
        }
        case "references_remove":
          await svc.removeReference(msg.name);
          this.postReferences();
          return;
        case "references_refresh":
          await svc.refreshReference(msg.name);
          this.postReferences();
          return;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      error("reference handler failed:", err);
      await this.view?.webview.postMessage({
        type: "config_error",
        message,
      } satisfies HostToWebviewMessage);
    }
  }

  /** v1.2.2：把当前 reference 列表快照推给 webview（ReferenceTab 渲染）。 */
  private postReferences(): void {
    const states = this.referenceNavigationService?.getStateList() ?? [];
    void this.view?.webview.postMessage({
      type: "references_list",
      references: states.map((s) => ({
        name: s.name,
        type: s.type,
        displayPath: s.displayPath,
        description: s.description,
        status: s.status,
        ...(s.origin ? { origin: s.origin } : {}),
      })),
    } satisfies HostToWebviewMessage);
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

  /**
   * 扩展停用时清理。返回 Promise，deactivate 把它回传给 VSCode，VSCode 会在拆卸宿主前
   * await（有内部超时）。这里必须 await lsp/mcp 的 stop()——否则它们是 detached 进程组，
   * 父宿主被杀后 language server 会 reparent 给 launchd 变成孤儿，占内存/持有文件句柄。
   * 用 Promise.race 加一个硬上限兜底，保证即便 stop 卡住也不永久阻塞 deactivate。
   */
  async dispose(): Promise<void> {
    this.host?.dispose();
    this.host = undefined;
    this.lspUnsubscribe?.();
    this.lspUnsubscribe = undefined;
    this.lspLogUnsubscribe?.();
    this.lspLogUnsubscribe = undefined;
    this.mcpUnsubscribe?.();
    this.mcpUnsubscribe = undefined;

    const stop = Promise.allSettled([
      this.lspService?.stop(),
      this.mcpService?.stop(),
      // v1.2 项目导航：释放 find_file 索引轮询定时器与 mtime 扫描（无外部进程，同步快）。
      this.projectNavigationService?.stop(),
    ]);
    // 硬上限 3s：client.shutdown 自带 1.5s 超时且 manager 并行关闭，正常远快于此；
    // 到点没停完也放行，进程是独立进程组，最坏情况下由 OS 在扩展宿主退出后回收
    // （POSIX detached 子进程虽会 reparent，但 shutdown 超时分支已对进程树发 SIGKILL）。
    // unref 让定时器在 stop 已快速完成时不拖住进程退出。
    await Promise.race([
      stop,
      new Promise((r) => {
        const t = setTimeout(r, 3000);
        t.unref?.();
      }),
    ]);

    this.lspService = undefined;
    this.mcpService = undefined;
    this.lspStatusBar?.dispose();
    this.lspStatusBar = undefined;
    // lspOutput 在 context.subscriptions 里，随扩展自动 dispose，这里不重复释放。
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
    /* 禁用按钮：灰化 + cursor 提示，让用户清楚看到点击不会触发（form 校验未通过 / busy 中）。 */
    button:disabled, button[disabled] { opacity: 0.45; cursor: not-allowed; background: var(--btn-bg); }
    button:disabled:hover, button[disabled]:hover { background: var(--btn-bg); }
    button.secondary:disabled, button.secondary[disabled] { opacity: 0.4; color: var(--fg); }
    /* 表单下方说明文字：默认灰；warn 变红——被 ReferenceSection 等 form 用来标记校验失败。 */
    .hint { font-size: 12px; opacity: 0.7; margin: 4px 0; }
    .hint.warn { color: var(--error); opacity: 1; }
    /* 标题栏 */
    .chat-header { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-bottom: 1px solid var(--border); }
    .icon-btn { font-size: 11px; padding: 2px 8px; position: relative; }
    /* 自定义 tooltip：原生 title 在 webview 里延迟高且不稳定，这里用 data-tooltip 做即时悬停提示。
       纯 CSS、无 JS；鼠标移开/失焦/按 ESC 后淡出。 */
    [data-tooltip]::after {
      content: attr(data-tooltip);
      position: absolute;
      top: calc(100% + 6px);
      left: 50%;
      transform: translateX(-50%);
      background: var(--vscode-editorHoverWidget-background, #252526);
      color: var(--vscode-editorHoverWidget-foreground, #cccccc);
      border: 1px solid var(--vscode-editorHoverWidget-border, #454545);
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 12px;
      font-weight: normal;
      line-height: 1.4;
      white-space: nowrap;
      z-index: 1000;
      pointer-events: none;
      opacity: 0;
      visibility: hidden;
      transition: opacity 0.1s ease 0.2s;
    }
    [data-tooltip]:hover::after,
    [data-tooltip]:focus-visible::after {
      opacity: 1;
      visibility: visible;
    }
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
    .composer-status { font-size: 11px; opacity: 0.6; display: flex; align-items: center; gap: 10px; }
    /* v1.2.1：活动编辑器指示器（输入框上方）。紧凑一行，hover 显示最近 8 个文件。 */
    .active-editor-indicator { display: flex; align-items: center; gap: 6px; font-size: 11px; opacity: 0.7; padding: 2px 8px; margin-bottom: 2px; min-height: 18px; }
    .active-editor-indicator .active-editor-icon { font-size: 12px; }
    .active-editor-indicator .active-editor-path { font-family: var(--mono, monospace); color: var(--link-fg, #3794ff); }
    .active-editor-indicator .active-editor-lang { font-size: 10px; opacity: 0.7; padding: 0 4px; border: 1px solid var(--border); border-radius: 3px; }
    /* v1.2.1 PR 7：@ 提及补全面板。紧贴输入行下方，选中项用主题色高亮。 */
    .mention-panel { max-height: 240px; overflow-y: auto; background: var(--vscode-editorWidget-background, var(--bg, #1e1e1e)); border: 1px solid var(--border); border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,0.3); margin: 2px 0 0 0; padding: 4px 0; }
    .mention-item { padding: 4px 10px; font-size: 12px; font-family: var(--mono, monospace); cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mention-item:hover { background: var(--tool-bg); }
    .mention-item-selected { background: var(--vscode-list-activeSelectionBackground, rgba(55,148,255,0.25)); color: var(--vscode-list-activeSelectionForeground, inherit); }
    .mention-empty { padding: 6px 10px; font-size: 11px; opacity: 0.6; }
    /* v1.1 LSP 面板内紧凑指示器（与原生状态栏同口径） */
    .lsp-chip { background: transparent; border: 1px solid var(--border); color: inherit; border-radius: 10px; padding: 1px 8px; font-size: 11px; cursor: pointer; font-family: var(--mono, monospace); opacity: 0.85; }
    .lsp-chip:hover { background: var(--tool-bg); opacity: 1; }
    .lsp-chip.has-error { border-color: var(--vscode-errorForeground, #f48771); color: var(--vscode-errorForeground, #f48771); }
    /* 欢迎消息 */
    .welcome { padding: 8px 4px; }
    /* 设置页（v1.1.1：左导航 + 右内容，取代原顶部 settings-tabs） */
    .settings-page { display: flex; flex-direction: column; height: 100vh; }
    .settings-header { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; border-bottom: 1px solid var(--border); }
    .settings-title { font-size: 13px; font-weight: 600; }
    .settings-body-wrap { flex: 1; display: flex; min-height: 0; }
    .settings-nav { display: flex; flex-direction: column; gap: 2px; padding: 8px 6px; border-right: 1px solid var(--border); min-width: 150px; overflow-y: auto; flex-shrink: 0; }
    .settings-nav-item { display: flex; align-items: center; gap: 8px; background: transparent; color: var(--fg); border: none; border-left: 2px solid transparent; padding: 6px 10px; font-size: 12px; text-align: left; cursor: pointer; border-radius: 0 4px 4px 0; }
    .settings-nav-item:hover { background: var(--vscode-list-hoverBackground, rgba(255,255,255,0.05)); }
    .settings-nav-item.active { background: var(--vscode-list-activeSelectionBackground, rgba(255,255,255,0.08)); border-left-color: var(--vscode-list-activeSelectionBackground, var(--btn-bg)); font-weight: 600; }
    .settings-nav-icon { font-size: 13px; width: 16px; text-align: center; flex-shrink: 0; }
    .settings-nav-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .settings-content { flex: 1; min-width: 0; overflow-y: auto; }
    .settings-body { flex: 1; overflow-y: auto; padding: 12px 16px; display: flex; flex-direction: column; gap: 16px; max-width: 820px; }
    /* tab 内顶部工具条（如 MCP 的 Refresh/Add） */
    .tab-toolbar { display: flex; gap: 6px; justify-content: flex-end; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--border); margin-bottom: 8px; }
    .settings-card { padding: 12px; border: 1px solid var(--border); border-radius: 4px; display: flex; flex-direction: column; gap: 8px; background: var(--tool-bg); }
    .settings-card h3 { margin: 0 0 4px; font-size: 12px; }
    .save-notes { min-height: 18px; }
    /* v0.21 设置页：provider 行、凭证状态、JSONC 编辑器 */
    .current-model { display: flex; align-items: center; gap: 6px; font-size: 12px; }
    .badge { font-size: 10px; padding: 1px 6px; border-radius: 8px; text-transform: uppercase; letter-spacing: 0.03em; }
    .badge.ok { background: color-mix(in srgb, var(--vscode-charts-green, #4ec9b0) 25%, transparent); color: var(--vscode-charts-green, #4ec9b0); }
    .badge.warn { background: color-mix(in srgb, var(--vscode-charts-red, #f48771) 25%, transparent); color: var(--vscode-charts-red, #f48771); }
    .badge.subtle { opacity: 0.6; background: var(--tool-bg); }
    /* v1.1.1：来源徽标——user(全局 jsonc) 用蓝、project(项目 jsonc) 用青，区分合并视图中的定义层 */
    .badge.scope-user { background: color-mix(in srgb, var(--vscode-charts-blue, #3794ff) 25%, transparent); color: var(--vscode-charts-blue, #3794ff); text-transform: none; letter-spacing: 0; }
    .badge.scope-project { background: color-mix(in srgb, var(--vscode-charts-green, #4ec9b0) 25%, transparent); color: var(--vscode-charts-green, #4ec9b0); text-transform: none; letter-spacing: 0; }
    /* provider/model 写入层选择器（Project/User radio + 默认模型 scope 下拉） */
    .scope-selector { display: flex; gap: 12px; margin: 6px 0; }
    .scope-option { display: flex; flex-direction: column; gap: 1px; cursor: pointer; font-size: 11px; }
    .scope-option-label { display: flex; align-items: center; gap: 4px; }
    .scope-option-hint { opacity: 0.6; font-size: 10px; padding-left: 20px; }
    .scope-select { width: auto !important; min-width: 110px; flex-shrink: 0; }
    .merge-legend { margin-top: 12px; padding: 8px 10px; background: var(--tool-bg); border-radius: 3px; font-size: 10px; opacity: 0.75; }
    .merge-legend-paths { font-family: var(--vscode-editor-font-family); margin-top: 2px; word-break: break-all; }
    /* 通用 tab 外观设置 */
    .general-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 0; }
    .general-label { font-size: 12px; display: flex; flex-direction: column; gap: 2px; }
    .general-hint { font-size: 11px; opacity: 0.6; margin: 0; }
    .general-number { width: 64px !important; text-align: right; flex-shrink: 0; }
    .general-row-checkbox { flex-direction: row !important; justify-content: space-between; align-items: center; cursor: pointer; }
    .general-row-checkbox input { width: auto !important; margin: 0; }
    /* 功能 tab */
    .feature-row { display: flex; align-items: flex-start; gap: 8px; padding: 4px 0; cursor: pointer; }
    .feature-row input { width: auto !important; margin: 2px 0 0; }
    .feature-text { display: flex; flex-direction: column; gap: 1px; }
    .feature-label { font-size: 12px; }
    .feature-hint { font-size: 11px; opacity: 0.6; line-height: 1.4; }
    .feature-websearch-note { margin-top: 6px; }
    .mode-radio-group { display: flex; flex-direction: column; gap: 6px; }
    .mode-radio { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; padding: 4px 0; }
    .mode-radio input { width: auto !important; margin: 2px 0 0; }
    .mode-radio-text { display: flex; flex-direction: column; gap: 1px; }
    .mode-radio-label { font-size: 12px; }
    .mode-radio-hint { font-size: 11px; opacity: 0.6; line-height: 1.4; }
    /* 配置文件 tab */
    .config-file-tab .setting-note { word-break: normal; }
    .jsonc-editor-large { min-height: 360px; }
    .config-file-actions { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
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
    .md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { margin: 12px 0 6px; }
    .md h1 { font-size: 15px; } .md h2 { font-size: 14px; } .md h3 { font-size: 13px; }
    .md ul, .md ol { margin: 4px 0 8px 20px; padding: 0; }
    .md li { margin: 2px 0; }
    /* 嵌套列表收紧顶部间距，避免多层缩进时空旷 */
    .md li > ul, .md li > ol { margin: 2px 0 2px 18px; }
    /* GFM 任务列表：去掉默认圆点，复选框与首行对齐 */
    .md li:has(> input[type="checkbox"]) { list-style: none; margin-left: -18px; }
    .md input[type="checkbox"] { margin: 0 6px 0 0; vertical-align: middle; }
    .md blockquote { border-left: 3px solid var(--vscode-textBlockQuote-border); padding-left: 8px; opacity: 0.85; margin: 4px 0; }
    .md a { color: var(--vscode-textLink-foreground); }
    .md del { opacity: 0.7; }
    /* GFM 表格：水平滚动 + 主题色边框/表头底色，适配窄侧栏 */
    .md table { border-collapse: collapse; margin: 6px 0; display: block; overflow-x: auto; font-size: 12px; }
    .md th, .md td { border: 1px solid var(--vscode-panel-border, rgba(255,255,255,0.12)); padding: 4px 8px; text-align: left; vertical-align: top; }
    .md th { background: var(--vscode-textCodeBlock-background, rgba(255,255,255,0.05)); font-weight: 600; }
    .md hr { border: none; border-top: 1px solid var(--vscode-panel-border, rgba(255,255,255,0.12)); margin: 10px 0; }
    /* 代码块：marked 输出 pre > code.hljs.language-xxx（无 .code 类）。 */
    .md pre { background: var(--tool-bg); padding: 8px; border-radius: 4px; overflow-x: auto; margin: 6px 0; }
    .md code { font-family: var(--vscode-editor-font-family); font-size: 12px; background: var(--tool-bg); padding: 1px 4px; border-radius: 2px; }
    .md pre code { background: none; padding: 0; white-space: pre; }
    .md strong { font-weight: 600; }
    /* highlight.js token 配色：默认按 Dark+ 取色（VSCode 深色是主力主题），
       再为 vscode-light 覆盖一套 Light+ 取色。不打包整份 hljs 主题 CSS。 */
    .hljs-comment, .hljs-quote { color: #6a9955; font-style: italic; }
    .hljs-keyword, .hljs-selector-tag, .hljs-literal, .hljs-section, .hljs-doctag { color: #569cd6; }
    .hljs-string, .hljs-attr, .hljs-template-tag, .hljs-template-variable, .hljs-addition, .hljs-regexp { color: #ce9178; }
    .hljs-number, .hljs-bullet, .hljs-link { color: #b5cea8; }
    .hljs-title, .hljs-title.function_, .hljs-title.class_ { color: #dcdcaa; }
    .hljs-variable, .hljs-attribute, .hljs-type, .hljs-built_in, .hljs-name { color: #9cdcfe; }
    .hljs-meta, .hljs-symbol, .hljs-deletion { color: #c586c0; }
    .hljs-emphasis { font-style: italic; }
    .hljs-strong { font-weight: 600; }
    body.vscode-light .hljs-comment, body.vscode-light .hljs-quote { color: #008000; }
    body.vscode-light .hljs-keyword, body.vscode-light .hljs-selector-tag, body.vscode-light .hljs-literal, body.vscode-light .hljs-section { color: #0000ff; }
    body.vscode-light .hljs-string, body.vscode-light .hljs-regexp, body.vscode-light .hljs-attr { color: #a31515; }
    body.vscode-light .hljs-number { color: #098658; }
    body.vscode-light .hljs-title, body.vscode-light .hljs-title.function_, body.vscode-light .hljs-title.class_ { color: #795e26; }
    body.vscode-light .hljs-variable, body.vscode-light .hljs-type, body.vscode-light .hljs-built_in, body.vscode-light .hljs-name { color: #001080; }
    body.vscode-light .hljs-meta { color: #af00db; }
    .md em { font-style: italic; }
    pre.diff { background: var(--tool-bg); padding: 6px 8px; border-radius: 3px; font-family: var(--vscode-editor-font-family); font-size: 12px; margin: 4px 0; }
    .diff-line { white-space: pre; }
    .diff-line.add { color: var(--vscode-gitDecoration-addedResourceForeground); }
    .diff-line.del { color: var(--vscode-gitDecoration-deletedResourceForeground); }
    .diff-line.hunk { color: var(--vscode-textBlockQuote-border); font-weight: 600; }
    button + button { margin-left: 6px; }
    /* v1.0 MCP 面板与组件样式 */
    .mcp-server-card { border: 1px solid var(--border); border-radius: 4px; padding: 8px 10px; margin-bottom: 8px; background: var(--tool-bg); }
    .mcp-server-row { display: flex; align-items: flex-start; gap: 8px; }
    .mcp-transport-icon { font-size: 14px; line-height: 1.4; opacity: 0.8; }
    .mcp-server-info { flex: 1; min-width: 0; }
    .mcp-server-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .mcp-endpoint { font-size: 11px; opacity: 0.65; word-break: break-all; font-family: var(--vscode-editor-font-family); margin-top: 2px; }
    .mcp-error { font-size: 11px; color: var(--error); margin-top: 4px; word-break: break-word; }
    .mcp-actions { display: flex; gap: 4px; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; }
    .mcp-actions button { font-size: 11px; padding: 2px 8px; }
    .mcp-tool-list { list-style: none; margin: 6px 0 0; padding: 6px 8px; max-height: 200px; overflow-y: auto; border-top: 1px solid var(--border); }
    .mcp-tool-list li { padding: 3px 0; font-size: 11px; display: flex; align-items: baseline; gap: 6px; }
    .mcp-tool-desc { opacity: 0.65; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mcp-status { text-transform: capitalize; letter-spacing: 0; font-size: 9px; }
    /* 背景用固定低透明度 rgba（不能直接拿 var(--vscode-charts-*) 当背景——它在 VSCode 里
       解析成纯色，和同变量的前景文字叠在一起会看不见）；文字才用 chart 主题变量取色。 */
    .mcp-connected { background: rgba(78,201,176,0.2); color: var(--vscode-charts-green, #4ec9b0); }
    .mcp-connecting { background: rgba(55,148,255,0.2); color: var(--vscode-charts-blue, #3794ff); }
    .mcp-untrusted, .mcp-needs-auth { background: rgba(255,165,0,0.2); color: var(--vscode-inputValidation-warningBorder, #cea24b); }
    .mcp-failed, .mcp-denied { background: rgba(255,0,0,0.2); color: var(--vscode-errorForeground, #f48771); }
    .mcp-disabled, .mcp-pending { opacity: 0.85; background: rgba(120,120,120,0.18); color: var(--vscode-descriptionForeground, #888); }
    /* ToolCard MCP badge + destructive 红框 */
    .tool-card.mcp-destructive { border-left-color: var(--error); }
    .mcp-tool-badge { font-size: 9px; background: rgba(55,148,255,0.2); color: var(--vscode-charts-blue, #3794ff); padding: 0 5px; border-radius: 8px; }
    .mcp-tool-badge.destructive { background: rgba(255,0,0,0.2); color: var(--vscode-errorForeground, #f48771); }
    /* elicitation 内联表单 */
    .mcp-elicitation { border-top: 1px solid var(--vscode-inputValidation-warningBorder, orange); background: var(--tool-bg); padding: 8px 12px; font-size: 12px; }
    .mcp-elicitation-title { font-size: 12px; margin-bottom: 4px; }
    .mcp-elicitation-msg { opacity: 0.85; margin-bottom: 8px; }
    .mcp-elicitation-fields { display: flex; flex-direction: column; gap: 6px; }
    .mcp-elicitation-field { display: flex; flex-direction: column; gap: 3px; }
    .mcp-elicitation-field input, .mcp-elicitation-field select { width: 100%; box-sizing: border-box; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 4px 6px; border-radius: 3px; font-size: 12px; }
    .mcp-elicitation-actions { display: flex; gap: 6px; margin-top: 8px; }
    /* untrusted trust 卡片 */
    .mcp-trust-card { margin: 8px 12px; border-color: var(--vscode-inputValidation-warningBorder, orange); }

    /* lsp 工具卡片标题副标题（op + file:line:col） */
    .tool-subtitle { opacity: 0.6; font-weight: normal; font-family: var(--mono, monospace); font-size: 11px; margin-left: 6px; }

    /* 诊断块（edit_file/write_file 结果里的 <diagnostics> 寄生块，spec §6.4/§11.2） */
    .diag-block { margin-top: 6px; border: 1px solid var(--vscode-errorForeground, #f48771); border-radius: 4px; overflow: hidden; font-size: 12px; }
    .diag-head { display: flex; align-items: center; gap: 6px; padding: 4px 8px; background: rgba(244,135,113,0.12); cursor: pointer; user-select: none; }
    .diag-icon { color: var(--vscode-errorForeground, #f48771); font-weight: 700; }
    .diag-summary { font-weight: 600; color: var(--vscode-errorForeground, #f48771); }
    .diag-file { font-family: var(--mono, monospace); opacity: 0.7; font-size: 11px; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .diag-toggle { opacity: 0.6; }
    .diag-list { list-style: none; margin: 0; padding: 0; max-height: 240px; overflow-y: auto; }
    .diag-item { display: flex; gap: 6px; padding: 3px 8px; align-items: baseline; cursor: pointer; }
    .diag-item:hover { background: var(--tool-bg); }
    .diag-loc { font-family: var(--mono, monospace); color: var(--vscode-charts-blue, #3794ff); font-size: 11px; white-space: nowrap; }
    .diag-source { opacity: 0.55; font-size: 10px; }
    .diag-msg { opacity: 0.9; }
    .diag-more { padding: 3px 8px; opacity: 0.6; font-style: italic; cursor: default; }

    /* 设置页 LSP 段（spec §11.3） */
    .lsp-section { margin-top: 18px; }
    .lsp-master-toggle { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; margin-bottom: 4px; }
    .lsp-server-list { display: flex; flex-direction: column; gap: 4px; margin: 8px 0; }
    .lsp-server-list.disabled { opacity: 0.5; pointer-events: none; }
    .lsp-server-row { display: flex; flex-direction: column; gap: 2px; padding: 4px 0; border-bottom: 1px solid var(--border); }
    .lsp-server-label { display: flex; align-items: center; gap: 6px; font-size: 12px; }
    .lsp-server-name { font-weight: 600; }
    .lsp-server-meta { display: flex; align-items: center; gap: 8px; padding-left: 24px; font-size: 11px; opacity: 0.7; }
    .lsp-exts { font-family: var(--mono, monospace); }
    .lsp-install-hint { display: inline-flex; align-items: center; gap: 6px; max-width: 420px; min-width: 0; }
    .lsp-install-hint-text { color: var(--vscode-charts-orange, #d7ba7d); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .lsp-install-hint .copy-btn { font-size: 10px; padding: 0 6px; height: 18px; line-height: 18px; border-radius: 3px; background: transparent; border: 1px solid var(--vscode-button-border, rgba(255,255,255,0.15)); color: var(--vscode-foreground); cursor: pointer; flex-shrink: 0; }
    .lsp-install-hint .copy-btn:hover { background: var(--vscode-button-hoverBackground, rgba(255,255,255,0.1)); }
    /* 启动失败的完整错误（含 stderr 尾部）：等宽预格式，红色左边框，可换行。 */
    .lsp-server-error {
      margin: 4px 0 4px 24px; padding: 6px 10px;
      font-family: var(--mono, monospace); font-size: 11px; line-height: 1.5;
      white-space: pre-wrap; word-break: break-word;
      color: var(--vscode-errorForeground, #f48771);
      background: var(--tool-bg, rgba(128,128,128,0.08));
      border-left: 2px solid var(--vscode-errorForeground, #f48771);
      border-radius: 3px; max-height: 160px; overflow: auto;
    }
    .jsonc-editor.small { min-height: 60px; font-size: 11px; }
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
