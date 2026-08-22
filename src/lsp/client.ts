/**
 * LspClient：对单个 LSP server 进程的完整会话封装。
 *
 * 这是内核里最接近协议的一层，职责：
 *   1. spawn server 子进程并建立 JSON-RPC 连接（vscode-jsonrpc，stdio）；
 *   2. 完成 initialize 握手，保存 server capabilities；
 *   3. 应答 server 的反向请求/通知（§5.3 表格）；
 *   4. 维护文档同步（didOpen/didChange，v1.1 全量）；
 *   5. 暴露业务请求薄封装（超时、取消、统一吞错）；
 *   6. 生命周期管理与崩溃上报。
 *
 * 刻意不引入 vscode-languageclient：它绑定 VS Code 宿主抽象，会与 Warpcode 自有的
 * workspace/permission/event 模型冲突。我们只用 vscode-jsonrpc 的消息层。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CancellationTokenSource,
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "vscode-jsonrpc/node";
import { MarkupContent, type Diagnostic, type Hover } from "vscode-languageserver-types";

import { WarpcodeError } from "../utils/errors.js";
import {
  DIAGNOSTICS_REQUEST_TIMEOUT_MS,
  DIAGNOSTICS_WAIT_TIMEOUT_MS,
  dedupeDiagnostics,
  mergeDiagnostics,
  normalizeDiagnostics,
} from "./diagnostic.js";
import { languageIdForPath } from "./language.js";
import { withContentModifiedRetry } from "../project-index/diagnostics/lsp-retry.js";
import { spawnLspServer } from "./process.js";
import {
  INITIALIZE_TIMEOUT_MS,
  LspMessageType,
  REQUEST_TIMEOUT_MS,
  SHUTDOWN_TIMEOUT_MS,
  type LspCallItem,
  type LspClient as ILspClient,
  type LspClientListeners,
  type LspDocumentSymbol,
  type LspHover,
  type LspLocation,
  type LspServerStatus,
  type LspServerView,
  type LspSpawnSpec,
  type LspWorkspaceSymbol,
  type OpenDocument,
} from "./types.js";

/** initialize 失败：区分于普通请求失败，上层据此把 server 标记 broken。 */
export class LspInitializeError extends WarpcodeError {}

export type LspClientOptions = {
  serverId: string;
  name?: string;
  root: string;
  spawn: LspSpawnSpec;
  /** 该 server 负责的扩展名（镜像 catalog 定义，供 UI 展示）。 */
  extensions?: string[];
  /** 是否为内置 catalog server（false=用户自定义）。 */
  builtin?: boolean;
  /** 定义所在配置层，供 UI 来源徽标。 */
  scope?: "builtin" | "user" | "project";
  installHint?: string;
  /**
   * initialize 超时覆盖（毫秒）。缺省 INITIALIZE_TIMEOUT_MS；manager 的 npx 降级重试
   * 传 NPX_INITIALIZE_TIMEOUT_MS（首次联网下载 server 及依赖，需要更长的宽限）。
   */
  initializeTimeoutMs?: number;
  /**
   * v1.2.2：所有已挂载 workspaceFolder 的绝对路径（workspaceRoot + extraRoots）。
   * initialize 时作为 workspaceFolders 传给 server；server 据此跨根路由。
   * 缺省 = [root]。
   */
  workspaceFolders?: string[];
  listeners?: LspClientListeners;
};

export class LspClient implements ILspClient {
  readonly serverId: string;
  readonly root: string;

  private readonly displayName: string;
  private readonly spec: LspSpawnSpec;
  private readonly extensions: string[];
  private readonly builtin: boolean;
  private readonly scope: "builtin" | "user" | "project";
  /** v1.2.2：所有 workspaceFolder（root + extraRoots）。 */
  private readonly workspaceFolders: string[];
  private readonly installHint?: string;
  private readonly initializeTimeoutMs?: number;
  private readonly listeners: LspClientListeners;

  private spawned: ReturnType<typeof spawnLspServer> | null = null;
  private connection: MessageConnection | null = null;
  private _status: LspServerStatus = "starting";
  private _ready = false;
  private dead = false;
  /** 已打开文档：path → 同步状态。 */
  private readonly files = new Map<string, OpenDocument>();
  /** 动态注册的 capability id → 注册项（PR-4 用它识别 pull diagnostics）。 */
  private readonly registrations = new Map<string, { method: string; registerOptions?: unknown }>();
  /** 进行中的 workDoneProgress token 集合（v1.1 只消费不展示）。 */
  private readonly progressTokens = new Set<string | number>();
  // ── 诊断双通道（spec §6） ──
  /** push 通道缓存：path → 最新一批 publishDiagnostics。 */
  private readonly pushDiagnostics = new Map<string, Diagnostic[]>();
  /** pull 通道缓存：path → 最新一次 textDocument/diagnostic 的 items。 */
  private readonly pullDiagnostics = new Map<string, Diagnostic[]>();
  /** 每个文件最近一次 push 到达的 version/时间戳，用于 push 新鲜度判定。 */
  private readonly diagVersion = new Map<string, { version: number; at: number }>();
  /** 每个文件最近一次 pull 到达的 version，用于 pull 新鲜度判定。 */
  private readonly pullVersion = new Map<string, number>();
  /** 等待某文件诊断的唤醒器集合（push 到达时逐一通知）。 */
  private readonly diagWaiters = new Set<(path: string, version: number) => void>();
  /** 防止并发 start。 */
  private startPromise: Promise<void> | null = null;

  constructor(options: LspClientOptions) {
    this.serverId = options.serverId;
    this.displayName = options.name ?? options.serverId;
    this.root = options.root;
    this.spec = options.spawn;
    this.extensions = options.extensions ?? [];
    this.builtin = options.builtin ?? false;
    this.scope = options.scope ?? (options.builtin ? "builtin" : "project");
    this.installHint = options.installHint;
    this.initializeTimeoutMs = options.initializeTimeoutMs;
    this.workspaceFolders = options.workspaceFolders ?? [options.root];
    this.listeners = options.listeners ?? {};
  }

  get ready(): boolean {
    return this._ready;
  }

  get status(): LspServerStatus {
    return this._status;
  }

  /** 当前脱敏视图，供状态事件/UI 使用。 */
  view(overrides: Partial<LspServerView> = {}): LspServerView {
    return {
      id: this.serverId,
      name: this.displayName,
      status: this._status,
      extensions: this.extensions,
      builtin: this.builtin,
      scope: this.scope,
      root: this.root,
      installHint: this.installHint,
      ...overrides,
    };
  }

  // ───────────────────────── 启动 / 握手 ─────────────────────────

  async start(signal?: AbortSignal): Promise<void> {
    if (this._ready) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart(signal);
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async doStart(external?: AbortSignal): Promise<void> {
    // 启动前把"实际执行的命令 + 工作目录"写进日志，让用户/排障能确认走的是项目本地、
    // 全局还是 npx 兜底分支（resolveBinOrNpx 已决定 command）。不打印 env（可能含密钥）。
    const isNpx = this.spec.command === "npx";
    const source = isNpx ? "npx 隔离缓存（本地/全局安装缺失或握手失败降级，首次可能联网下载）" : "local/global binary";
    this.listeners.onLog?.(
      `[${this.displayName}] starting via ${source}: ${this.spec.command} ${this.spec.args.join(" ")} (cwd: ${this.root})`,
    );
    const spawned = spawnLspServer({
      command: this.spec.command,
      args: this.spec.args,
      env: this.spec.env,
      cwd: this.root,
      // Windows 上解析到 node_modules/.bin/*.cmd shim 时需经 shell 运行。
      shell: this.spec.shell,
      // 把 server stderr 逐行透传给上层（VSCode Output channel 持久展示），
      // 同时仍由 process.ts 保留 4KB 尾部用于错误消息后缀。
      onStderr: (line) => this.listeners.onLog?.(`[${this.displayName}] ${line}`),
    });
    this.spawned = spawned;

    // 先确认进程真正 spawn（command 存在），再在 stdio 上建立 jsonrpc 连接。
    // ENOENT 等错误在此 reject，避免在出错流上建连产生 unhandled rejection。
    try {
      await spawned.whenSpawned;
    } catch (error) {
      this.dead = true;
      this.setStatus("error", `failed to spawn '${this.spec.command}': ${(error as Error).message}`);
      await this.terminateNow();
      throw new LspInitializeError(`LSP server '${this.displayName}' failed to start`, {
        hint: this.installHint ?? `make sure '${this.spec.command}' is installed and on PATH`,
        cause: error,
      });
    }

    spawned.child.on("exit", (code, signal) => {
      // 预期内的关闭（shutdown 流程）不报错。
      if (this.dead) return;
      this.dead = true;
      this._ready = false;
      const reason = signal ? `signal ${signal}` : `code ${code ?? "?"}`;
      // 崩溃的真正原因通常在 stderr 最后几行（模块缺失/配置错误/端口占用）。把尾部
      // 拼进错误，UI/用户才能定位问题，而不是只看到一个无信息的 "exited code 1"。
      const tail = spawned.stderrTail().trim();
      const suffix = tail ? `: ${tail.slice(-500)}` : "";
      this.setStatus("error", `language server exited (${reason})${suffix}`);
      this.connection?.dispose();
    });
    spawned.child.on("error", (error) => {
      if (this.dead) return;
      this.dead = true;
      this.setStatus("error", error.message);
    });

    const connection = createMessageConnection(
      new StreamMessageReader(spawned.child.stdout),
      new StreamMessageWriter(spawned.child.stdin),
    );
    this.connection = connection;
    this.registerHandlers(connection);
    // 终止竞态：shutdown 终止进程树时，writer 可能仍有 in-flight 写入，底层 socket
    // 销毁会触发 error/close。这里统一吞掉（debug 日志），避免 unhandled rejection。
    connection.onError(([error]) => {
      if (process.env.WARPCODE_DEBUG === "1") {
        process.stderr.write(`[lsp:${this.serverId}] connection error: ${error.message}\n`);
      }
    });
    connection.onClose(() => {
      if (!this.dead && this._ready) {
        this.dead = true;
        this._ready = false;
        this.setStatus("error", "language server connection closed");
      }
    });
    connection.listen();

    // initialize 带超时（默认 45s，npx 降级路径放宽到 120s）；可被外部 AbortSignal 取消。
    const cts = new CancellationTokenSource();
    const onAbort = () => cts.cancel();
    external?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => cts.cancel(), this.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS);
    timeout.unref?.();

    let initializeResult: { capabilities?: Record<string, unknown> };
    try {
      initializeResult = await connection.sendRequest("initialize", this.buildInitializeParams(), cts.token);
    } catch (error) {
      clearTimeout(timeout);
      external?.removeEventListener("abort", onAbort);
      // initialize 失败/超时前，server 常把原因写在 stderr（握手参数不兼容、缺依赖等）。
      const tail = spawned.stderrTail().trim();
      const suffix = tail ? ` (server log: ${tail.slice(-500)})` : "";
      this.setStatus("error", `initialize failed: ${(error as Error).message}${suffix}`);
      await this.terminateNow();
      throw new LspInitializeError(`LSP server '${this.displayName}' failed to initialize`, {
        hint: this.installHint,
        cause: error,
      });
    }
    clearTimeout(timeout);
    external?.removeEventListener("abort", onAbort);

    this.serverCapabilities = (initializeResult.capabilities ?? {}) as Record<string, unknown>;
    this._ready = true;
    this.setStatus("ready");

    // 握手后发 initialized 通知与初始配置。这些是 fire-and-forget：若 server 恰在
    // 此刻退出，底层 stdin 销毁会让 write reject，统一 catch 避免 unhandled rejection。
    connection.sendNotification("initialized", {}).catch(() => undefined);
    if (this.spec.initializationOptions) {
      connection.sendNotification("workspace/didChangeConfiguration", {
        settings: this.spec.initializationOptions,
      }).catch(() => undefined);
    }
  }

  private serverCapabilities: Record<string, unknown> = {};

  /** 构造 initialize 参数与最小 client capabilities（spec §5.2）。 */
  private buildInitializeParams(): Record<string, unknown> {
    const rootUri = pathToFileURL(this.root.endsWith("/") ? this.root : `${this.root}/`).href;
    return {
      processId: process.pid,
      rootUri,
      workspaceFolders: this.workspaceFolders.map((folder, i) => ({
        uri: pathToFileURL(folder.endsWith("/") ? folder : `${folder}/`).href,
        // 第一个用 displayName（保留原行为），后续用 basename 让 server 区分。
        name: i === 0 ? this.displayName : folder.split(/[\\/]/).pop() ?? folder,
      })),
      initializationOptions: this.spec.initializationOptions ?? {},
      capabilities: {
        textDocument: {
          synchronization: { didOpen: true, didChange: true, willSave: false, willSaveWaitUntil: false },
          publishDiagnostics: { relatedInformation: true, tagSupport: { valueSet: [1, 2] } },
          // 声明支持层级 DocumentSymbol：否则 server 按协议默认返回扁平 SymbolInformation
          // （归一化虽兼容两种形状，但层级形状带 selectionRange/children，信息更完整）。
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          // pull diagnostics：声明支持 identifier 并行与 relatedDocuments（PR-4 使用）。
          diagnostic: {
            dynamicRegistration: true,
            relatedDocumentSupport: true,
            identifierSupport: true,
          },
        },
        workspace: {
          configuration: true,
          didChangeConfiguration: { dynamicRegistration: false },
          didChangeWatchedFiles: { dynamicRegistration: true },
          workspaceFolders: true,
          // 占位：v1.1 对 workspace/diagnostic/refresh 只回 null，不主动发全项目请求。
          diagnostics: {},
        },
        window: {
          workDoneProgress: true,
          showMessage: { messageActionItem: { additionalPropertiesSupport: true } },
          showDocument: { support: false },
        },
        general: {
          // 声明接受 markdown / plaintext，让 hover 等返回我们能渲染的内容。
          markdown: { parser: "marked", version: "1.2.0" },
        },
      },
    };
  }

  // ───────────────────────── 反向请求 / 通知 ─────────────────────────

  private registerHandlers(connection: MessageConnection): void {
    // workspace/configuration：按 section 从 initializationOptions 取值返回。
    connection.onRequest("workspace/configuration", (params: { items?: { section?: string }[] }) => {
      const settings = this.spec.initializationOptions ?? {};
      return (params.items ?? []).map((item) => {
        if (!item.section) return settings;
        // 支持点号路径取嵌套值（如 "tsserver.useSyntaxServer"）。
        return item.section.split(".").reduce<unknown>((acc, key) =>
          acc && typeof acc === "object" ? (acc as Record<string, unknown>)[key] : undefined, settings);
      });
    });

    connection.onRequest("workspace/workspaceFolders", () => {
      return this.workspaceFolders.map((folder, i) => ({
        uri: pathToFileURL(folder.endsWith("/") ? folder : `${folder}/`).href,
        name: i === 0 ? this.displayName : folder.split(/[\\/]/).pop() ?? folder,
      }));
    });

    // 不主动重拉全项目诊断；返回 null 让 server 不等待（留 v1.2）。
    connection.onRequest("workspace/diagnostic/refresh", () => null);
    connection.onRequest("window/workDoneProgress/create", (params: { token?: string | number }) => {
      if (params.token !== undefined) this.progressTokens.add(params.token);
      return null;
    });
    // client/registerCapability：记录动态注册，PR-4 据此识别 textDocument/diagnostic。
    connection.onRequest("client/registerCapability", (params: { registrations?: { id: string; method: string; registerOptions?: unknown }[] }) => {
      for (const reg of params.registrations ?? []) {
        this.registrations.set(reg.id, { method: reg.method, registerOptions: reg.registerOptions });
      }
      return null;
    });
    connection.onRequest("client/unregisterCapability", (params: { unregisterations?: { id: string }[] }) => {
      for (const unreg of params.unregisterations ?? []) {
        this.registrations.delete(unreg.id);
      }
      return null;
    });

    connection.onNotification("$/progress", (params: { token?: string | number; value?: { kind?: string; title?: string; message?: string } }) => {
      if (params.token === undefined) return;
      if (params.value?.kind === "end") {
        this.progressTokens.delete(params.token);
      }
      // v1.1 只消费、不展示百分比；title 可作为状态提示转发（server 自报的进度文案）。
      const title = params.value?.title ?? params.value?.message;
      if (title && this._status === "starting") {
        this.emitStatus({ progressTitle: title });
      }
    });

    connection.onNotification("window/logMessage", (params: { message?: string }) => {
      if (process.env.WARPCODE_DEBUG === "1" && params.message) {
        process.stderr.write(`[lsp:${this.serverId}] ${params.message}\n`);
      }
    });
    connection.onNotification("window/showMessage", (params: { type?: LspMessageType; message?: string }) => {
      if (params.message) this.listeners.onShowMessage?.(params.type ?? LspMessageType.Info, params.message);
    });

    connection.onNotification(
      "textDocument/publishDiagnostics",
      (params: { uri?: string; version?: number; diagnostics?: unknown[] }) => {
        if (!params.uri) return;
        let hostPath: string;
        try {
          hostPath = fileURLToPath(params.uri);
        } catch {
          hostPath = params.uri;
        }
        const items = normalizeDiagnostics(params.diagnostics);
        this.pushDiagnostics.set(hostPath, items);
        const version = params.version ?? this.files.get(hostPath)?.version ?? 0;
        this.diagVersion.set(hostPath, { version, at: Date.now() });
        // 转发原始事件给上层（manager/runtime 可做状态展示）。
        this.listeners.onPublishDiagnostics?.(params.uri, items as never[]);
        // 唤醒所有在等这个文件诊断的 waitForDiagnostics（首次打开即播种）。
        for (const wake of this.diagWaiters) wake(hostPath, version);
      },
    );
  }

  // ───────────────────────── 文档同步 ─────────────────────────

  async syncDocument(path: string, text?: string): Promise<number> {
    const content = text ?? await readFile(path, "utf8");
    const uri = pathToFileURL(path).href;
    const languageId = languageIdForPath(path);
    const existing = this.files.get(path);

    if (!existing) {
      this.files.set(path, { uri, languageId, version: 0, text: content });
      this.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 0, text: content },
      });
      return 0;
    }

    // 已打开：version++ 发全量 didChange（v1.1 不做增量 diff）。
    existing.version += 1;
    existing.text = content;
    this.sendNotification("textDocument/didChange", {
      textDocument: { uri, version: existing.version },
      contentChanges: [{ text: content }],
    });
    return existing.version;
  }

  /**
   * 确保文件已被 server 初步分析过再发语义请求。
   *
   * 为什么需要这个：tsserver 等 language server 在 didOpen 后是异步构建项目图的，
   * didOpen 刚返回就发 references / definition（跨文件）会拿到不完整结果（只能找到
   * 本文件内的引用，找不到 import 方 / 调用方）。
   *
   * 策略：
   *   - 已经收到过该文件的诊断（push 或 pull，含空诊断）→ 立即返回，零开销；
   *   - 首次打开 → 等首帧诊断到达或短超时（~250ms），哪个先到用哪个；
   *   - server 既不 push 也不支持 pull → 立即返回（没什么可等的）。
   *
   * 250ms 的依据：探针显示 tsserver 在 500ms 内基本能完成单文件的 import 解析；
   * 设 250ms 是"给它点时间但不让用户体感卡顿"的折中——等不到也没关系，结果可能
   * 只是少几个跨文件引用，不会报错。
   */
  async ensureFileAnalyzed(path: string, signal?: AbortSignal): Promise<void> {
    // 既不 push 也不 pull 的 server：没信号可等。
    if (!this.supportsPull() && !this.serverPushesFor(path)) return;
    // 已经分析过（任一通道给过 ≥0 版本的响应）→ 零开销直接返回。
    if (this.hasChannelResponse(path, 0)) return;
    // 否则等一下，最多 250ms。用 version=0 因为首次打开的初始版本就是 0。
    await this.waitForDiagnostics(path, 0, signal, 250).catch(() => undefined);
  }

  // ───────────────────────── 诊断（push + pull 双通道） ─────────────────────────

  /** 读取某文件合并去重后的诊断（push + pull 缓存）。 */
  getDiagnostics(path: string): Diagnostic[] {
    return mergeDiagnostics(this.pushDiagnostics.get(path), this.pullDiagnostics.get(path));
  }

  /**
   * 编辑/写入后等待当前文件诊断，race-to-unblock（spec §6.3）。
   *
   * 并行启动 pushWaiter（订阅 publishDiagnostics）和 pullWaiter（发 textDocument/diagnostic），
   * 任一通道为当前文件产出诊断就立即 resolve；慢通道在后台继续写缓存。整体 5s 兜底，
   * 超时返回当前已有缓存（可能为空）。**绝不阻塞 turn 超过超时上限。**
   *
   * @param version 调用方期望的文档版本（didChange 后的递增版本）；push 只有 version
   *                匹配（或更新）才解锁，避免拿到上一版陈旧诊断。
   */
  async waitForDiagnostics(
    path: string,
    version: number,
    signal?: AbortSignal,
    timeoutMs: number = DIAGNOSTICS_WAIT_TIMEOUT_MS,
  ): Promise<Diagnostic[]> {
    // 既不 push 也不 pull 的 server：直接返回空，不等待。
    if (!this.supportsPull() && !this.serverPushesFor(path)) {
      return this.getDiagnostics(path);
    }

    // 任一通道已就"该版本"给出过响应（可能是空诊断，干净文件就是空）→ 立即返回。
    if (this.hasChannelResponse(path, version)) {
      return this.getDiagnostics(path);
    }

    return await new Promise<Diagnostic[]>((resolve) => {
      let resolved = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (force: boolean) => {
        if (resolved) return;
        // 非强制解锁时，要求至少有一个通道就该版本响应过（含空结果）；
        // 这样干净文件在 server push/pull 空诊断后立即解锁，而不是干等 5s。
        if (!force && !this.hasChannelResponse(path, version)) return;
        resolved = true;
        cleanup();
        resolve(this.getDiagnostics(path));
      };

      // ① push 通道：订阅唤醒器，匹配路径和版本即解锁（空诊断也算）。
      const wake = (p: string, v: number) => {
        if (p === path && v >= version) finish(false);
      };
      this.diagWaiters.add(wake);

      // 外部中断（turn 被 abort）：立刻用缓存返回，不等 pull。
      const onAbort = () => finish(true);
      signal?.addEventListener("abort", onAbort, { once: true });

      // ② pull 通道：静态报告 + 每个 identifier 并行发起，任一命中即解锁。
      const pullJobs: Promise<void>[] = [];
      if (this.supportsPull()) {
        const reports = [
          this.requestDiagnosticReport(path, undefined, signal),
          ...this.pullIdentifiers().map((id) => this.requestDiagnosticReport(path, id, signal)),
        ];
        for (const job of reports) {
          pullJobs.push(
            job.then(({ byFile, matched }) => {
              for (const [target, items] of byFile) {
                // 关联文件也写缓存（供后续/其他文件读取），但不因此解锁当前文件。
                this.pullDiagnostics.set(target, dedupeDiagnostics(items));
              }
              if (matched) {
                this.pullVersion.set(path, version);
                finish(false);
              }
            }),
          );
        }
      }

      // ③ 整体超时兜底：用当前已有诊断解锁，绝不阻塞 turn。
      timer = setTimeout(() => finish(true), timeoutMs);
      timer.unref?.();

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.diagWaiters.delete(wake);
        signal?.removeEventListener("abort", onAbort);
      };

      // 慢通道不丢弃：后台 pull 结果继续 merge（不 await，不阻塞 resolve）。
      void Promise.allSettled(pullJobs);
    });
  }

  /**
   * 是否已有任一通道就"≥ version 的版本"给出过响应。
   *
   * push 以 diagVersion 记录；pull 以 pullVersion 记录。空诊断也算响应——干净文件
   * 就是零诊断，server 分析完成后会回空报告，此时不该让 turn 干等满 5s。
   */
  private hasChannelResponse(path: string, version: number): boolean {
    const pushV = this.diagVersion.get(path)?.version ?? -1;
    const pullV = this.pullVersion.get(path) ?? -1;
    return pushV >= version || pullV >= version;
  }

  /** 该 server 是否静态声明或动态注册了 pull diagnostics。 */
  private supportsPull(): boolean {
    const staticPull = getCapability(this.serverCapabilities, "diagnosticProvider");
    const dynamicPull = [...this.registrations.values()].some((r) => r.method === "textDocument/diagnostic");
    return staticPull || dynamicPull;
  }

  /** 动态注册的 pull identifier（如 eslint 注册多个分析器），去重后用于并行拉取。 */
  private pullIdentifiers(): string[] {
    const ids: string[] = [];
    for (const reg of this.registrations.values()) {
      if (reg.method !== "textDocument/diagnostic") continue;
      const id = (reg.registerOptions as { identifier?: string } | undefined)?.identifier;
      if (id) ids.push(id);
    }
    return [...new Set(ids)];
  }

  /**
   * 该 server 是否"可能 push"诊断。
   *
   * LSP 没有单独的 push capability——`textDocument/publishDiagnostics` 是通知，server
   * 无需声明即可发。v1.1 保守假设所有 server 都可能 push（只-pull 的 server 由 pull
   * 通道负责，多等一个不会来的 push 不影响：pull 先到即解锁，5s 兜底也会返回）。
   */
  private serverPushesFor(_path: string): boolean {
    return true;
  }

  /**
   * 发起一次 textDocument/diagnostic（单个 identifier），带 5s 超时与失败降级。
   *
   * @returns byFile：主文档 + relatedDocuments 的诊断；matched：主文档是否有 items。
   */
  private async requestDiagnosticReport(
    path: string,
    identifier: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ byFile: Map<string, Diagnostic[]>; matched: boolean }> {
    const connection = this.connection;
    if (!connection || this.dead || !this._ready) return { byFile: new Map(), matched: false };

    const cts = new CancellationTokenSource();
    const onAbort = () => cts.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => cts.cancel(), DIAGNOSTICS_REQUEST_TIMEOUT_MS);
    timeout.unref?.();

    let report: unknown;
    try {
      report = await connection.sendRequest<unknown>(
        "textDocument/diagnostic",
        {
          textDocument: { uri: pathToFileURL(path).href },
          ...(identifier ? { identifier } : {}),
        },
        cts.token,
      );
    } catch {
      return { byFile: new Map(), matched: false };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      cts.dispose();
    }

    return this.parseDiagnosticReport(path, report);
  }

  /** 解析 DocumentDiagnosticReport：主文档 items + relatedDocuments，归一化并归类。 */
  private parseDiagnosticReport(
    path: string,
    report: unknown,
  ): { byFile: Map<string, Diagnostic[]>; matched: boolean } {
    const byFile = new Map<string, Diagnostic[]>();
    if (!report || typeof report !== "object") return { byFile, matched: false };

    const r = report as { items?: unknown; relatedDocuments?: Record<string, unknown> };
    if (Array.isArray(r.items)) {
      byFile.set(path, normalizeDiagnostics(r.items));
    }

    if (r.relatedDocuments && typeof r.relatedDocuments === "object") {
      for (const [uri, related] of Object.entries(r.relatedDocuments)) {
        let relatedPath: string;
        try {
          relatedPath = fileURLToPath(uri);
        } catch {
          relatedPath = uri;
        }
        const items = (related as { items?: unknown })?.items;
        if (Array.isArray(items)) byFile.set(relatedPath, normalizeDiagnostics(items));
      }
    }

    return { byFile, matched: byFile.has(path) };
  }

  /** 直接发通知的薄封装（连接断开/写入失败时静默忽略，不抛错）。 */
  private sendNotification(method: string, params: unknown): void {
    if (!this.connection || this.dead) return;
    try {
      // sendNotification 返回 writer promise；进程恰在此时退出会让 stdin 销毁而 reject。
      Promise.resolve(this.connection.sendNotification(method, params)).catch(() => undefined);
    } catch {
      /* 连接竞态：进程刚退出。业务请求路径会各自处理错误。 */
    }
  }

  // ───────────────────────── 业务请求 ─────────────────────────

  async hover(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspHover | null> {
    const uri = pathToFileURL(path).href;
    const raw = await this.sendRequest<Hover | null>("textDocument/hover", {
      textDocument: { uri },
      position: { line, character },
    }, signal);
    if (!raw) return null;
    const text = hoverToMarkdown(raw.contents);
    if (!text) return null;
    return raw.range
      ? { text, range: { start: raw.range.start, end: raw.range.end } }
      : { text };
  }

  async definition(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[] | undefined> {
    const raw = await this.sendRequest<unknown>("textDocument/definition", {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
    }, signal);
    return toLocations(raw);
  }

  /**
   * v1.2：跳转类型定义（textDocument/typeDefinition）。
   *
   * 与 definition 的区别：definition 跳到值/函数的声明处，typeDefinition 跳到光标处
   * 表达式"类型"的声明处（例如推断为某个 interface 时跳到该 interface）。server 不支持时
   * 返回 undefined/空，由上层扇出按"该 server 无结果"处理。
   */
  async typeDefinition(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[] | undefined> {
    const raw = await this.sendRequest<unknown>("textDocument/typeDefinition", {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
    }, signal);
    return toLocations(raw);
  }

  /**
   * v1.2：导出当前 client 已缓存的全部诊断快照（供 workspace 级 lsp_diagnostics 聚合）。
   *
   * 只返回 server 已经分析过的文件（push 通道 publishDiagnostics 过的，或 pull 通道拉到的），
   * 不会主动触发全项目分析——那是 lsp_diagnostics 工具 file 路径的职责。路径统一转成相对
   * workspace root 的 POSIX 形式，两个通道的诊断用既有 mergeDiagnostics 合并去重。
   */
  snapshotDiagnostics(): Array<{ relativePath: string; diagnostics: Diagnostic[] }> {
    const out: Array<{ relativePath: string; diagnostics: Diagnostic[] }> = [];
    const keys = new Set<string>([...this.pushDiagnostics.keys(), ...this.pullDiagnostics.keys()]);
    for (const hostPath of keys) {
      const merged = mergeDiagnostics(this.pushDiagnostics.get(hostPath), this.pullDiagnostics.get(hostPath));
      if (merged.length === 0) continue;
      out.push({ relativePath: this.toRelativePath(hostPath), diagnostics: merged });
    }
    return out;
  }

  /** 把 server 返回的宿主绝对路径转成相对 root 的 POSIX 路径（/ 分隔）。 */
  private toRelativePath(hostPath: string): string {
    const rel = path.relative(this.root, hostPath);
    return rel.split(path.sep).join("/");
  }

  async references(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[] | undefined> {
    const raw = await this.sendRequest<unknown>("textDocument/references", {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
      context: { includeDeclaration: true },
    }, signal);
    return Array.isArray(raw) ? toLocations(raw) : [];
  }

  async implementation(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[] | undefined> {
    const raw = await this.sendRequest<unknown>("textDocument/implementation", {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
    }, signal);
    return toLocations(raw);
  }

  async documentSymbol(path: string, signal?: AbortSignal): Promise<LspDocumentSymbol[] | undefined> {
    const raw = await this.sendRequest<unknown>("textDocument/documentSymbol", {
      textDocument: { uri: pathToFileURL(path).href },
    }, signal);
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizeSymbol);
  }

  async workspaceSymbol(query: string, signal?: AbortSignal): Promise<LspWorkspaceSymbol[] | undefined> {
    const raw = await this.sendRequest<unknown>("workspace/symbol", { query }, signal);
    if (!Array.isArray(raw)) return [];
    return toWorkspaceSymbols(raw);
  }

  /**
   * incoming calls 两步：先 prepareCallHierarchy 拿到根 CallHierarchyItem，再对每个根
   * 发 callHierarchy/incomingCalls 并扁平化。server 不支持时返回 undefined。
   */
  async incomingCalls(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspCallItem[] | undefined> {
    const items = await this.prepareCallHierarchy(path, line, character, signal);
    if (!items || items.length === 0) return [];
    const all = await Promise.all(
      items.map((item) =>
        this.sendRequest<unknown[]>("callHierarchy/incomingCalls", { item }, signal).then((r) => ({ item, r })),
      ),
    );
    const out: LspCallItem[] = [];
    for (const { r } of all) {
      if (!Array.isArray(r)) continue;
      for (const inc of r as Array<{ from: { name: string; kind: number; uri?: string; range?: { start: { line: number; character: number } }; selectionRange?: { start: { line: number; character: number } } } }>) {
        const loc = toLocations(inc.from)[0];
        if (!loc) continue;
        out.push({ name: inc.from.name, kind: inc.from.kind, location: loc });
      }
    }
    return out;
  }

  async outgoingCalls(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspCallItem[] | undefined> {
    const items = await this.prepareCallHierarchy(path, line, character, signal);
    if (!items || items.length === 0) return [];
    const all = await Promise.all(
      items.map((item) =>
        this.sendRequest<unknown[]>("callHierarchy/outgoingCalls", { item }, signal).then((r) => ({ r })),
      ),
    );
    const out: LspCallItem[] = [];
    for (const { r } of all) {
      if (!Array.isArray(r)) continue;
      for (const outc of r as Array<{ to: { name: string; kind: number; uri?: string; range?: { start: { line: number; character: number } }; selectionRange?: { start: { line: number; character: number } } }; fromRanges?: unknown[] }>) {
        const loc = toLocations(outc.to)[0];
        if (!loc) continue;
        out.push({ name: outc.to.name, kind: outc.to.kind, location: loc });
      }
    }
    return out;
  }

  private async prepareCallHierarchy(
    path: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<unknown[] | undefined> {
    const raw = await this.sendRequest<unknown>("textDocument/prepareCallHierarchy", {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
    }, signal);
    return Array.isArray(raw) ? raw : [];
  }

  supports(path: string): boolean {
    return getCapability(this.serverCapabilities, path);
  }

  /**
   * 发送带超时/取消/统一吞错的请求。
   *
   * - 10s 超时（initialize 除外，它有自己的 45s）；
   * - 外部 AbortSignal 触发时取消请求（$/cancelRequest）；
   * - 任何失败返回 undefined，调用方按"该 server 无结果"处理，不拖垮扇出。
   *
   * 返回 undefined 表示无结果/失败；返回 null 表示 server 明确返回 null（语义同无结果，
   * 但保留区分以便上层调试）。
   */
  protected async sendRequest<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T | undefined> {
    const connection = this.connection;
    if (!connection || this.dead || !this._ready) return undefined;

    const cts = new CancellationTokenSource();
    const onAbort = () => cts.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => cts.cancel(), REQUEST_TIMEOUT_MS);
    timeout.unref?.();

    try {
      // ContentModified(-32801) 退避重试放在最内层：只有这里能在错误被吞成 undefined 之前
      // 看到 error.code。外层（manager/tool）拿到的永远是 resolved 值，无法据此重试。
      return await withContentModifiedRetry(
        () => connection.sendRequest<T>(method, params, cts.token),
        signal,
      );
    } catch (error) {
      // 请求被取消/超时/进程退出：单个 server 失败不应让多 server 扇出整体失败。
      if (process.env.WARPCODE_DEBUG === "1") {
        process.stderr.write(`[lsp:${this.serverId}] ${method} failed: ${(error as Error).message}\n`);
      }
      return undefined;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      cts.dispose();
    }
  }

  // ───────────────────────── 生命周期 ─────────────────────────

  async shutdown(): Promise<void> {
    this.dead = true;
    const connection = this.connection;
    if (connection && this._ready) {
      // shutdown 握手带超时：协议要求 server 必须响应，但卡死/异常的 server 可能永不响应。
      // 若不限时，后续 terminateNow()（真正 kill 进程树那步）就永远不执行——重载窗口时会
      // 留下 detached 的孤儿 server 进程（父宿主被 VSCode 杀掉，子进程 reparent 给 launchd）。
      // 超时后直接放弃握手强杀。用 Promise.race 而非 CancellationToken，避免依赖底层版本。
      const shutdownTimeout = new Promise<void>((resolve) =>
        setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref?.(),
      );
      await Promise.race([
        connection.sendRequest("shutdown", null).catch(() => undefined),
        shutdownTimeout,
      ]);
      // sendNotification 返回的是底层 writer 的 promise：进程随后被终止可能使
      // stdin 销毁，这里 catch 掉，避免 write-after-end 变成 unhandled rejection。
      await Promise.resolve(connection.sendNotification("exit")).catch(() => undefined);
    }
    await this.terminateNow();
  }

  private async terminateNow(): Promise<void> {
    const spawned = this.spawned;
    this.spawned = null;
    const connection = this.connection;
    this.connection = null;
    if (connection) {
      // end() 让 writer 把已排队的响应（如 workDoneProgress/create 的 null 应答）
      // flush 完再关闭，避免 in-flight 写入因 stdin 销毁而 reject。
      try {
        connection.end();
      } catch {
        /* 连接已关闭 */
      }
      connection.dispose();
    }
    // 给底层 socket 一个 tick 排空，再终止进程树。
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (spawned) {
      await spawned.terminate().catch(() => undefined);
    }
  }

  // ───────────────────────── 状态上报 ─────────────────────────

  private setStatus(status: LspServerStatus, error?: string): void {
    this._status = status;
    // 把状态迁移（尤其 error）也写进日志通道，让宿主 Output 面板能按时间线看到
    // "starting → ready" 或 "exited (code 1)" 与 stderr 的对应关系。
    this.listeners.onLog?.(`[${this.displayName}] status: ${status}${error ? ` — ${error}` : ""}`);
    this.emitStatus(error ? { status, error } : { status });
  }

  private emitStatus(overrides: Partial<LspServerView>): void {
    this.listeners.onStatus?.(this.view(overrides));
  }
}

/** 把 LSP hover contents（MarkedString | MarkedString[] | MarkupContent）归一化成 markdown。 */
function hoverToMarkdown(contents: Hover["contents"]): string {
  if (!contents) return "";
  if (MarkupContent.is(contents)) return contents.value.trim();
  if (typeof contents === "string") return contents.trim();
  if (Array.isArray(contents)) {
    // MarkedString[]：每项是 string 或 { language, value }。
    return contents
      .map((part) => (typeof part === "string" ? part.trim() : `\`\`\`${part.language}\n${part.value}\n\`\`\``))
      .filter(Boolean)
      .join("\n\n");
  }
  // 单个 { language, value }（代码块 MarkedString）。
  return `\`\`\`${contents.language}\n${contents.value}\n\`\`\``;
}

/** 把 LSP Location | Location[] | LocationLink[] 归一化成 LspLocation[]（uri 转宿主路径）。 */
function toLocations(raw: unknown): LspLocation[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: LspLocation[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    // 位置载体有两种：Location/LocationLink 平铺 uri+range；SymbolInformation（workspace/symbol
    // 的标准返回形状）把 Location 包在 .location 里。不解开后者会导致所有结果被静默丢弃。
    const nested = (item as { location?: unknown }).location;
    const holder = nested && typeof nested === "object"
      ? nested as Record<string, unknown>
      : item as Record<string, unknown>;
    const uri = holder.uri ?? holder.targetUri;
    // LocationLink 用 targetSelectionRange 作为光标落点，range 作为目标范围。
    const sel = holder.targetSelectionRange ?? holder.range;
    if (!uri || !sel) continue;
    let hostPath: string;
    try {
      hostPath = fileURLToPath(uri as string);
    } catch {
      hostPath = uri as string;
    }
    const range = holder.range as { start?: { line: number; character: number }; end?: { line: number; character: number } } | undefined;
    out.push({
      path: hostPath,
      line: (sel as { start: { line: number; character: number } }).start.line,
      character: (sel as { start: { line: number; character: number } }).start.character,
      endLine: range?.end?.line,
      endCharacter: range?.end?.character,
    });
  }
  return out;
}

/**
 * 把 workspace/symbol 的 SymbolInformation[]（或兼容形态）归一化成 LspWorkspaceSymbol[]。
 *
 * 复用 toLocations 的 uri/range 解析，再额外保留 name/kind/containerName——这三个字段是
 * kind 过滤和结果展示必需的，普通 LspLocation 不携带。
 */
function toWorkspaceSymbols(raw: unknown[]): LspWorkspaceSymbol[] {
  const out: LspWorkspaceSymbol[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const sym = item as { name?: unknown; kind?: unknown; containerName?: unknown };
    const loc = toLocations([item])[0];
    if (!loc) continue;
    out.push({
      ...loc,
      name: typeof sym.name === "string" ? sym.name : "",
      kind: typeof sym.kind === "number" ? sym.kind : 0,
      ...(typeof sym.containerName === "string" ? { containerName: sym.containerName } : {}),
    });
  }
  return out;
}

/** 递归归一化 DocumentSymbol（含 children）；SymbolInformation[] 形态在 v1.1 不特别支持。 */
function normalizeSymbol(raw: unknown): LspDocumentSymbol {
  const s = raw as {
    name: string;
    kind: number;
    detail?: string;
    range?: { start: { line: number; character: number }; end: { line: number; character: number } };
    selectionRange?: { start: { line: number; character: number } };
    children?: unknown[];
    // SymbolInformation（扁平形状）把唯一的位置包在 .location 里。
    location?: { uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } };
  };
  // 扁平 SymbolInformation（server 未收到 hierarchicalDocumentSymbolSupport 声明时的
  // 协议默认形状）：range 从 location.range 取，selectionRange 退化为 range 起点，无子级。
  if (s.location && !s.range) {
    const r = s.location.range;
    return {
      name: s.name,
      kind: s.kind,
      range: {
        startLine: r.start.line,
        startCharacter: r.start.character,
        endLine: r.end.line,
        endCharacter: r.end.character,
      },
      selectionRange: { startLine: r.start.line, startCharacter: r.start.character },
      children: [],
    };
  }
  // 层级 DocumentSymbol：range 缺失时兜底 location.range/零范围，selectionRange 退化为
  // range 起点（协议要求两字段存在，这里防脏实现抛 TypeError）。
  const r = s.range ?? s.location?.range ?? { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  const selection = s.selectionRange ?? { start: r.start };
  return {
    name: s.name,
    kind: s.kind,
    detail: s.detail,
    range: {
      startLine: r.start.line,
      startCharacter: r.start.character,
      endLine: r.end.line,
      endCharacter: r.end.character,
    },
    selectionRange: {
      startLine: selection.start.line,
      startCharacter: selection.start.character,
    },
    children: Array.isArray(s.children) ? s.children.map(normalizeSymbol) : [],
  };
}

/** 点号路径取 capability 值（如 "definitionProvider"、"callHierarchyProvider"）。 */
function getCapability(capabilities: Record<string, unknown>, path: string): boolean {
  let cur: unknown = capabilities;
  for (const key of path.split(".")) {
    if (!cur || typeof cur !== "object" || !(key in (cur as Record<string, unknown>))) return false;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur !== false && cur !== null && cur !== undefined;
}
