/**
 * LspManager：LSP 内核对上层（工具 / runtime）的总入口。
 *
 * 职责（spec §7）：
 *   1. 按文件扩展名把请求路由到一个或多个 LspClient（同文件可被多 server 接管）；
 *   2. 按 (root, serverId) 缓存 client，spawn 去重，失败入 broken 本会话不再重试；
 *   3. 扇出请求到多 server，单 server 失败不影响整体，结果扁平化；
 *   4. 崩溃重启一次（最多一次，避免循环）。
 *
 * manager 不直接读配置/进程环境：构造时传入已解析的 LspServer 列表（catalog + 用户自定义
 * 合并后的结果），保持 kernel 与 config/runtime 解耦。
 */
import path from "node:path";

import type { Diagnostic } from "vscode-languageserver-types";

import { LspClient } from "./client.js";
import { dedupeDiagnostics, formatDiagnosticsReport } from "./diagnostic.js";
import { probeBinary } from "./wait-for-server.js";
import { NPX_INITIALIZE_TIMEOUT_MS } from "./types.js";
import type {
  LspCallItem,
  LspClient as ILspClient,
  LspClientListeners,
  LspDocumentSymbol,
  LspHover,
  LspLocation,
  LspServer,
  LspServerView,
  LspSpawnSpec,
  LspWorkspaceSymbol,
} from "./types.js";

export type LspManagerOptions = {
  servers: LspServer[];
  workspaceRoot: string;
  /**
   * v1.2.2：reference 根列表（额外 workspaceFolder）。
   *
   * addRoot/removeRoot 改这个数组；getClientForUri 先按 workspaceRoot 试再按 extraRoots 试。
   * 新建 client.initialize 时全部 roots 一起作为 workspaceFolders 传给 server。
   *
   * 不替换 workspaceRoot——后者是诊断注入器定位"主项目"用，不参与 reference 路由。
   */
  extraRoots?: string[];
  listeners?: LspClientListeners;
  /**
   * 总开关（features.lsp）。false 时 manager 不做任何路由/spawn（getClients 返回空、
   * reportAfterWrite 返回 undefined），但 listStatuses 仍把所有 server 列为 "disabled"，
   * 供设置页渲染"置灰的完整列表"——而不是清空列表让用户无从重新启用。
   */
  enabled?: boolean;
  /**
   * 用户显式 enabled:false 的内置 server 的展示信息。它们不参与路由/spawn，但 listStatuses
   * 仍会以 status:"disabled" 列出，供设置页渲染"未勾选"的内置项。
   */
  disabledServers?: Array<{
    id: string;
    name?: string;
    extensions: string[];
    scope: "builtin" | "user" | "project";
    installHint?: string;
  }>;
};

/** 缓存键：项目根 + server id。同根同 server 复用一个 client。 */
type ClientKey = string;

function keyFor(root: string, serverId: string): ClientKey {
  return `${serverId}::${root}`;
}

export class LspManager {
  private readonly clients = new Map<ClientKey, ILspClient>();
  /** 正在 initialize 的 client，按 key 去重，避免并发触发多次 spawn。 */
  private readonly spawning = new Map<ClientKey, Promise<ILspClient | null>>();
  /** 本会话启动失败的 (root,serverId)，不再重试。 */
  private readonly broken = new Set<ClientKey>();
  /**
   * 每个 key 的运行中崩溃次数；崩溃后允许重启一次，第二次崩溃入 broken（防循环）。
   */
  private readonly crashCount = new Map<ClientKey, number>();
  /**
   * 经 npx 降级重试成功启动的 key：握手失败 -> npx 重试成功的 client。视图据此带
   * degraded 标记，UI 可提示"用 npx 临时副本运行，建议按 installHint 装本地版本"。
   */
  private readonly degradedKeys = new Set<ClientKey>();
  /**
   * 失败 key 的最后一次错误快照（含 installHint）。client 失败后会被从 clients 移除，
   * 但这里保留错误，让 listStatuses 在后续其他 server 广播时仍能把它显示成 ✗ error，
   * 而不是回退成"无 root 的 starting"被状态栏过滤掉（否则失败的 server 会从 UI 消失）。
   */
  private readonly failures = new Map<
    ClientKey,
    { root: string; error: string; installHint?: string }
  >();

  private readonly listeners: LspClientListeners;
  /** 运行时后补的状态监听者（构造后由 runtime 桥接 typed 事件）。 */
  private readonly extraListeners: LspClientListeners[] = [];

  constructor(private readonly options: LspManagerOptions) {
    this.listeners = options.listeners ?? {};
    // v1.2.2：复制 extraRoots 数组避免外部 mutation 影响内部路由；缺省空数组。
    this.options.extraRoots = [...(options.extraRoots ?? [])];
  }

  /**
   * v1.2.2：把 reference absDir 加入 extraRoots。
   *
   * 不重建已有 client——`(root, serverId)` cache key 保留；新开 client 时新 root
   * 自动出现在 workspaceFolders 列表里。
   *
   * 幂等：重复 add 同一路径不重复入数组。
   */
  addRoot(absDir: string): void {
    if (!this.options.extraRoots!.includes(absDir)) {
      this.options.extraRoots!.push(absDir);
    }
  }

  /**
   * v1.2.2：从 extraRoots 移除 reference absDir。
   *
   * **不**杀 client——cache 保留（key = (root, serverId)，client 仍按 root 缓存）。
   * 移除后该 client 不会被新请求命中（getClients 不返回该 root 的 client）。
   * 下次同 absDir 重新 attach 时复用同一 client，零成本。
   */
  removeRoot(absDir: string): void {
    this.options.extraRoots = this.options.extraRoots!.filter((r) => r !== absDir);
  }

  /**
   * 追加一组 listener（构造后绑定，用于 runtime 把内核状态桥成 typed 事件）。
   * 与构造时传入的 listeners 同时生效；返回 detach 函数。
   */
  setListeners(listeners: LspClientListeners): () => void {
    this.extraListeners.push(listeners);
    return () => {
      const i = this.extraListeners.indexOf(listeners);
      if (i >= 0) this.extraListeners.splice(i, 1);
    };
  }

  /** 向构造 listener 和所有后补 listener 广播一个状态视图。 */
  private emitStatus(view: LspServerView): void {
    this.listeners.onStatus?.(view);
    for (const l of this.extraListeners) l.onStatus?.(view);
  }

  /**
   * 输出一行 LSP 相关日志（广播给所有 onLog 监听者，最终进 VSCode Output 面板）。
   * 工具层可以调用它来记录 warmup / 重试等诊断信息。
   */
  log(line: string): void {
    this.emitLog(line);
  }

  /** 向构造 listener 和所有后补 listener 广播一行 server 日志（stderr / 状态迁移）。 */
  private emitLog(line: string): void {
    this.listeners.onLog?.(line);
    for (const l of this.extraListeners) l.onLog?.(line);
  }

  /** 当前已启用的 server 定义（供设置页/UI 列出）。 */
  listServers(): LspServer[] {
    return this.options.servers;
  }

  // ───────────────────────── 路由 ─────────────────────────

  /**
   * 返回能处理该文件的所有已连接 client。
   *
   * 路由步骤（spec §7.1）：扩展名匹配 → root 发现（root() 返回 undefined 则跳过）→
   * broken 跳过 → 缓存/spawn 去重 → 初始化失败入 broken。
   */
  async getClients(filePath: string): Promise<ILspClient[]> {
    // 总开关关闭：不路由、不 spawn 任何 server（设置页仍能看到完整列表为置灰态）。
    if (this.options.enabled === false) return [];
    const ext = path.extname(filePath).toLowerCase();
    const basename = filePath.split(/[\\/]/).pop() ?? "";
    const result: ILspClient[] = [];

    for (const server of this.options.servers) {
      // 无扩展名文件按完整文件名匹配（Dockerfile 等）；有扩展名按扩展名集合匹配。
      const matches = ext
        ? server.extensions.includes(ext)
        : server.extensions.some((e) => e.toLowerCase() === basename.toLowerCase());
      if (!matches) continue;

      const root = server.root(filePath);
      if (!root) continue; // 如 gopls 找不到 go.mod：不启动。

      const key = keyFor(root, server.id);
      if (this.broken.has(key)) continue;

      const cached = this.clients.get(key);
      if (cached && cached.ready) {
        result.push(cached);
        continue;
      }

      const client = await this.spawnClient(server, root, key);
      if (client) result.push(client);
    }

    return result;
  }

  private spawnClient(server: LspServer, root: string, key: ClientKey): Promise<ILspClient | null> {
    const existing = this.spawning.get(key);
    if (existing) return existing;

    const promise = this.doSpawn(server, root, key);
    this.spawning.set(key, promise);
    promise.finally(() => this.spawning.delete(key));
    return promise;
  }

  private async doSpawn(server: LspServer, root: string, key: ClientKey): Promise<ILspClient | null> {
    // 二进制探测：缺失则标记 broken 并上报带 installHint 的 error 状态，不反复 ENOENT。
    const spec = server.spawn(root);
    const probe = await probeBinary(spec.command);
    if (!probe.found) {
      this.broken.add(key);
      const error = `command not found: ${spec.command}`;
      this.failures.set(key, { root, error, installHint: server.installHint });
      this.emitStatus({
        id: server.id,
        name: server.name ?? server.id,
        status: "error",
        root,
        extensions: server.extensions,
        builtin: server.builtin ?? false,
        scope: server.scope ?? (server.builtin ? "builtin" : "project"),
        error,
        installHint: server.installHint,
      });
      return null;
    }

    const first = await this.launchClient(server, root, key, spec);
    if (first) return first;

    // 握手失败（二进制存在但 initialize 失败/进程立刻退出）：解析层无法预判这类失败
    // （依赖缺失、版本不兼容等），只能运行时兜底。若 server 声明了 npxFallback 且本次
    // 不是 npx 启动，自动降级重试一次——npx 缓存里包与依赖同装，成功率最高。
    const fallback = server.npxFallback?.(root);
    if (spec.command === "npx" || !fallback) {
      this.broken.add(key);
      return null;
    }
    const npxProbe = await probeBinary(fallback.command);
    if (!npxProbe.found) {
      this.emitLog(`[${server.name ?? server.id}] npx fallback unavailable: command not found: ${fallback.command}`);
      this.broken.add(key);
      return null;
    }
    this.emitLog(
      `[${server.name ?? server.id}] local/global binary failed to initialize, retrying via npx fallback: ` +
      `${fallback.command} ${fallback.args.join(" ")}`,
    );
    const retried = await this.launchClient(server, root, key, fallback, {
      degraded: true,
      initializeTimeoutMs: NPX_INITIALIZE_TIMEOUT_MS,
    });
    if (retried) return retried;

    // 降级也失败：入 broken，本会话不再重试（错误详情已由 onStatus error 路径记录）。
    this.broken.add(key);
    return null;
  }

  /**
   * 用给定 spec 创建 client 并完成 initialize。成功返回 client；失败返回 null（进程
   * 已由 client 自行清理、error 状态已广播、failures 已记录，broken 的判定留给调用方，
   * 因为调用方可能还想做 npx 降级重试）。
   */
  private async launchClient(
    server: LspServer,
    root: string,
    key: ClientKey,
    spec: LspSpawnSpec,
    opts: { degraded?: boolean; initializeTimeoutMs?: number } = {},
  ): Promise<ILspClient | null> {
    const degraded = opts.degraded ?? false;

    const client = new LspClient({
      serverId: server.id,
      name: server.name,
      root,
      spawn: spec,
      extensions: server.extensions,
      builtin: server.builtin ?? false,
      scope: server.scope ?? (server.builtin ? "builtin" : "project"),
      installHint: server.installHint,
      initializeTimeoutMs: opts.initializeTimeoutMs,
      // v1.2.2：把 workspaceRoot + 所有 extraRoots 作为 workspaceFolders 传给 server。
      workspaceFolders: [this.options.workspaceRoot, ...(this.options.extraRoots ?? [])],
      listeners: {
        ...this.listeners,
        // onLog 同时广播给构造 listener 和后补 listener（runtime/宿主借此把完整 server
        // 日志写进持久 Output 面板）。不放在 ...this.listeners 展开之后，避免被覆盖。
        onLog: (line) => this.emitLog(line),
        onStatus: (view) => {
          // 降级启动的 client：所有状态视图都带 degraded 标记（含 ready 后的快照）。
          const enriched = degraded ? { ...view, degraded: true } : view;
          this.emitStatus(enriched);
          if (view.status === "error") {
            this.clients.delete(key);
            // 记住错误，让后续快照仍把该 server 显示成 ✗（client 已被删，否则会退回 starting）。
            this.failures.set(key, {
              root,
              error: view.error ?? "language server failed",
              installHint: server.installHint,
            });
            // 最多重启一次：这是第二次运行中崩溃，入 broken 不再重试，避免崩溃循环。
            const crashes = (this.crashCount.get(key) ?? 0) + 1;
            this.crashCount.set(key, crashes);
            if (crashes >= 2) this.broken.add(key);
          } else if (view.status === "ready") {
            // 成功就绪（含崩溃后重启成功）：清除历史失败标记。
            this.failures.delete(key);
          }
        },
      },
    });

    // 关键：在 start() 之前就把 client 放进缓存。start() 内部 initialize 成功会
    // setStatus("ready") 并同步触发 onStatus -> listStatuses 快照；若此时还没 set，
    // 快照会把该 server 误判为"未启动的 starting（无 root）"，被状态栏过滤掉，且
    // start() 返回后不再补发广播，导致状态栏永远看不到 ready（spec §11.1）。
    this.clients.set(key, client);
    // 先广播一次"starting（带 root）"，让状态栏在 initialize（gopls/rust-analyzer
    // 首次可能数十秒）期间就显示等待态；client 自身只在状态迁移时发射，不发初始态。
    this.emitStatus({
      id: server.id,
      name: server.name ?? server.id,
      status: "starting",
      root,
      extensions: server.extensions,
      builtin: server.builtin ?? false,
      scope: server.scope ?? (server.builtin ? "builtin" : "project"),
      installHint: server.installHint,
      ...(degraded ? { degraded: true } : {}),
    });

    try {
      await client.start();
    } catch {
      this.clients.delete(key);
      return null;
    }

    if (degraded) this.degradedKeys.add(key);
    // 成功启动：清空崩溃计数，重置"重启一次"配额。
    this.crashCount.delete(key);
    return client;
  }

  // ───────────────────────── 扇出 ─────────────────────────

  /**
   * 对所有能处理 file 的 client 执行 fn，扁平化结果，单 client 失败被吞成空数组。
   *
   * 执行 fn 前会先 ensureFileAnalyzed：给刚 didOpen 的文件一点时间让 server 构建项目图，
   * 避免 references/definition 等跨文件查询在冷启动时返回不完整结果。
   */
  async run<T>(filePath: string, fn: (client: ILspClient) => Promise<T[] | undefined>): Promise<T[]> {
    const clients = await this.getClients(filePath);
    const results = await Promise.all(
      clients.map(async (c) => {
        await c.ensureFileAnalyzed?.(filePath).catch(() => undefined);
        return fn(c).catch(() => undefined);
      }),
    );
    return results.filter((r): r is T[] => Array.isArray(r)).flat();
  }

  /** 对所有已连接的活跃 client 扇出（workspaceSymbol 等无文件上下文的操作）。 */
  async runAll<T>(fn: (client: ILspClient) => Promise<T[] | undefined>): Promise<T[]> {
    const clients = [...this.clients.values()];
    const results = await Promise.all(
      clients.map((c) => (c.ready ? fn(c).catch(() => undefined) : undefined)),
    );
    return results.filter((r): r is T[] => Array.isArray(r)).flat();
  }

  /** 文件是否至少有一个可处理它的 server（扩展名/root 层面，不保证已连接）。 */
  hasServerForFile(filePath: string): boolean {
    if (this.options.enabled === false) return false;
    const ext = path.extname(filePath).toLowerCase();
    const basename = filePath.split(/[\\/]/).pop() ?? "";
    return this.options.servers.some((server) => {
      const matches = ext
        ? server.extensions.includes(ext)
        : server.extensions.some((e) => e.toLowerCase() === basename.toLowerCase());
      return matches && server.root(filePath) !== undefined;
    });
  }

  /**
   * 通知 server 文件内容变化（lsp 工具查询前调用）。
   *
   * 对每个能处理该文件的 client 发 didOpen/didChange，保证 server 看到最新内容。
   * 只同步、不等待诊断（查询语义结果不需要等 push/pull）。
   */
  async touchFile(filePath: string, text: string): Promise<void> {
    const clients = await this.getClients(filePath);
    await Promise.all(clients.map((c) => c.syncDocument(filePath, text).catch(() => undefined)));
  }

  /**
   * 编辑/写入落盘后调用：同步最新内容 → race-to-unblock 等诊断 → 格式化注入块。
   *
   * 这是 onFileWritten 钩子的内核实现。对每个能处理该文件的 client：
   *   1. syncDocument 拿到本次 didChange 版本号；
   *   2. waitForDiagnostics 等该版本（或更新）的 push/pull 诊断，5s 兜底；
   *   3. 合并所有 client 的诊断、去重、格式化成 `<diagnostics>` 块返回。
   *
   * 没有匹配 server 或无 error 时返回 undefined（调用方据此不追加内容）。
   * 单个 client 失败被吞掉，不影响其他 server 和编辑结果。
   */
  async reportAfterWrite(absPath: string, text: string, signal?: AbortSignal): Promise<string | undefined> {
    const clients = await this.getClients(absPath);
    if (clients.length === 0) return undefined;

    const allDiagnostics: Diagnostic[] = [];
    await Promise.all(
      clients.map(async (client) => {
        try {
          const version = await client.syncDocument(absPath, text);
          const diagnostics = await client.waitForDiagnostics(absPath, version, signal);
          allDiagnostics.push(...diagnostics);
        } catch {
          /* 单个 server 诊断失败不影响编辑结果 */
        }
      }),
    );

    const merged = dedupeDiagnostics(allDiagnostics);
    const rel = path.relative(this.options.workspaceRoot, absPath);
    const displayPath = rel.startsWith("..") ? absPath : rel;
    return formatDiagnosticsReport(displayPath, merged);
  }

  /**
   * v1.2：查询单个文件的诊断（lsp_diagnostics scope=file 用）。
   *
   * 与 reportAfterWrite 同源逻辑，但语义是"主动查询"而非"编辑后回调"：syncDocument 最新内容
   * → race-to-unblock 等该版本诊断 → 跨 server 合并去重。不格式化，返回原始 Diagnostic[]，
   * 由工具层按 severity 过滤并展示。无匹配 server 时返回空数组。
   */
  async getFileDiagnostics(absPath: string, text: string, signal?: AbortSignal): Promise<Diagnostic[]> {
    const clients = await this.getClients(absPath);
    if (clients.length === 0) return [];
    const all: Diagnostic[] = [];
    await Promise.all(
      clients.map(async (client) => {
        try {
          const version = await client.syncDocument(absPath, text);
          const diagnostics = await client.waitForDiagnostics(absPath, version, signal);
          all.push(...diagnostics);
        } catch {
          /* 单个 server 失败不影响结果 */
        }
      }),
    );
    return dedupeDiagnostics(all);
  }

  // ───────────────────────── 5 个 operation（PR-2） ─────────────────────────

  async hover(filePath: string, line: number, character: number, signal?: AbortSignal): Promise<LspHover[]> {
    return (await this.run(filePath, (c) => c.hover(filePath, line, character, signal).then((h) => (h ? [h] : [])))).filter(Boolean);
  }

  async definition(filePath: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[]> {
    return this.run(filePath, (c) => c.definition(filePath, line, character, signal));
  }

  /** v1.2：textDocument/typeDefinition（扇出到所有能处理该文件的 server）。 */
  async typeDefinition(filePath: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[]> {
    return this.run(filePath, (c) => c.typeDefinition(filePath, line, character, signal));
  }

  async references(filePath: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[]> {
    return this.run(filePath, (c) => c.references(filePath, line, character, signal));
  }

  async implementation(filePath: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[]> {
    return this.run(filePath, (c) => c.implementation(filePath, line, character, signal));
  }

  /** incoming/outgoing calls：取第一个有结果的 server（调用层级跨 server 合并意义不大）。 */
  async incomingCalls(filePath: string, line: number, character: number, signal?: AbortSignal): Promise<LspCallItem[]> {
    const clients = await this.getClients(filePath);
    for (const c of clients) {
      await c.ensureFileAnalyzed?.(filePath, signal).catch(() => undefined);
      const result = await c.incomingCalls(filePath, line, character, signal).catch(() => undefined);
      if (result && result.length > 0) return result;
    }
    return [];
  }

  async outgoingCalls(filePath: string, line: number, character: number, signal?: AbortSignal): Promise<LspCallItem[]> {
    const clients = await this.getClients(filePath);
    for (const c of clients) {
      await c.ensureFileAnalyzed?.(filePath, signal).catch(() => undefined);
      const result = await c.outgoingCalls(filePath, line, character, signal).catch(() => undefined);
      if (result && result.length > 0) return result;
    }
    return [];
  }

  async documentSymbol(filePath: string, signal?: AbortSignal): Promise<LspDocumentSymbol[]> {
    // documentSymbol 不像定位类那样跨 server 合并有意义：取第一个有结果的 server。
    const clients = await this.getClients(filePath);
    for (const c of clients) {
      await c.ensureFileAnalyzed?.(filePath, signal).catch(() => undefined);
      const result = await c.documentSymbol(filePath, signal).catch(() => undefined);
      if (result && result.length > 0) return result;
    }
    return [];
  }

  async workspaceSymbol(query: string, signal?: AbortSignal, limit = 50): Promise<LspWorkspaceSymbol[]> {
    // 按 kind/filePath 过滤由调用方做；这里只扇出扁平化并截断总数。
    // 空 query 是合法的（协议允许，多数 server 返回全量符号），默认上限比有 query 时大。
    const all = await this.runAll((c) => c.workspaceSymbol(query, signal));
    return all.slice(0, limit);
  }

  /**
   * v1.2：聚合所有已连接 server 的诊断快照（workspace 级 lsp_diagnostics 用）。
   *
   * 只覆盖 server 已经分析过的文件（push 推送过或 pull 拉取过的），不触发新的全项目分析——
   * 那是 lsp_diagnostics file 路径（touchFile + waitForDiagnostics）的职责。按相对路径
   * 合并跨 server 的同一文件诊断并去重。
   */
  async collectWorkspaceDiagnostics(): Promise<Array<{ relativePath: string; diagnostics: Diagnostic[] }>> {
    const all = await this.runAll((c) => Promise.resolve(c.snapshotDiagnostics()));
    const byPath = new Map<string, Diagnostic[]>();
    for (const entry of all) {
      const existing = byPath.get(entry.relativePath);
      byPath.set(
        entry.relativePath,
        existing ? dedupeDiagnostics([...existing, ...entry.diagnostics]) : entry.diagnostics,
      );
    }
    return [...byPath.entries()].map(([relativePath, diagnostics]) => ({ relativePath, diagnostics }));
  }

  /** 按 serverId 查找任意一个 root 下的失败记录（单工作区通常只有一个 root）。 */
  private findFailure(serverId: string): { root: string; error: string; installHint?: string } | undefined {
    for (const [key, failure] of this.failures) {
      if (key.startsWith(`${serverId}::`)) return failure;
    }
    return undefined;
  }

  /** 当前所有启用/失败/禁用 server 的脱敏视图，供设置页/状态栏。 */
  listStatuses(): LspServerView[] {
    const masterOff = this.options.enabled === false;

    const live = this.options.servers.map((server) => {
      // 总开关关闭：所有 server 一律 disabled（不显示真实 client 状态，因为不会有连接）。
      if (masterOff) {
        return {
          id: server.id,
          name: server.name ?? server.id,
          status: "disabled" as const,
          extensions: server.extensions,
          builtin: server.builtin ?? false,
          scope: server.scope ?? (server.builtin ? "builtin" : "project"),
          installHint: server.installHint,
        };
      }
      // 找该 server 任意一个缓存 client 的状态（npx 降级重试成功的补 degraded 标记，
      // 与 onStatus 广播路径保持一致）。
      for (const [key, client] of this.clients.entries()) {
        if (client.serverId === server.id) {
          const view = (client as LspClient).view();
          return this.degradedKeys.has(key) ? { ...view, degraded: true } : view;
        }
      }
      // client 已不在缓存：若它曾失败（二进制缺失 / initialize 失败 / 崩溃入 broken），
      // 持续显示 ✗ error——否则会退回"无 root 的 starting"被状态栏过滤掉，导致失败 server
      // 从 UI 消失，用户既看不到错误也拿不到 installHint。
      const failure = this.findFailure(server.id);
      if (failure) {
        return {
          id: server.id,
          name: server.name ?? server.id,
          status: "error" as const,
          root: failure.root,
          extensions: server.extensions,
          builtin: server.builtin ?? false,
          scope: server.scope ?? (server.builtin ? "builtin" : "project"),
          error: failure.error,
          installHint: failure.installHint ?? server.installHint,
        };
      }
      return {
        id: server.id,
        name: server.name ?? server.id,
        status: "starting" as const,
        extensions: server.extensions,
        builtin: server.builtin ?? false,
        scope: server.scope ?? (server.builtin ? "builtin" : "project"),
        installHint: server.installHint,
      };
    });

    // 被用户 enabled:false 的内置 server：以 disabled 状态列出，供设置页渲染未勾选项。
    // 它们不在 options.servers 里，因此不会被路由/spawn。
    const disabled = (this.options.disabledServers ?? []).map((s) => ({
      id: s.id,
      name: s.name ?? s.id,
      status: "disabled" as const,
      extensions: s.extensions,
      builtin: true,
      scope: s.scope,
      installHint: s.installHint,
    }));

    return [...live, ...disabled];
  }

  /**
   * 增量更新配置（per-server 开关 / 添加自定义 server / 改总开关时调用）。
   *
   * 与 dispose + 重建的区别：只停掉"从活动列表消失"的 server（被禁用/删除的），
   * 其他正在运行的 server 进程保持不动——避免用户取消勾选一个 server 时把所有
   * LSP server 都杀掉重启。
   *
   * 注意：如果某 server 的 spawn 配置（command/args/initOptions）发生变化，
   * 它旧的 client 仍在运行，但新的 spawn 配置要等该 client 下次重启才生效。
   * 这在当前场景下可接受——内置 server 的配置很少变，自定义 server 改配置后
   * 用户可手动重启扩展；而频繁操作的"勾选/取消勾选"走的是 id 增删路径，能正确处理。
   *
   * 返回 true 表示做了增量更新（有 server 被停掉或总开关变化），false 表示无需操作。
   */
  async updateConfig(next: {
    servers: LspServer[];
    enabled: boolean;
    disabledServers?: LspManagerOptions["disabledServers"];
  }): Promise<boolean> {
    const prevEnabled = this.options.enabled !== false;
    const nextEnabled = next.enabled;
    const prevIds = new Set(this.options.servers.map((s) => s.id));
    const nextIds = new Set(next.servers.map((s) => s.id));

    // 找出从活动列表消失的 server id（被禁用/删除），停掉它们的 client。
    const removedIds: string[] = [];
    for (const id of prevIds) {
      if (!nextIds.has(id)) removedIds.push(id);
    }

    // 总开关从开变关：停掉所有 client（等价于 dispose，但保留 manager 实例和配置）。
    const masterTurnOff = prevEnabled && !nextEnabled;

    let changed = false;

    if (masterTurnOff) {
      await Promise.all([...this.clients.values()].map((c) => c.shutdown().catch(() => undefined)));
      this.clients.clear();
      this.spawning.clear();
      changed = true;
    } else if (removedIds.length > 0) {
      // 只停被移除的 server 的 client，其他正在运行的保留。
      const removed = new Set(removedIds);
      const toStop: Promise<void>[] = [];
      for (const [key, client] of this.clients) {
        if (removed.has(client.serverId)) {
          toStop.push(
            client.shutdown().catch(() => undefined).then(() => {
              this.clients.delete(key);
              this.spawning.delete(key);
              this.broken.delete(key);
              this.crashCount.delete(key);
              this.failures.delete(key);
            }),
          );
        }
      }
      await Promise.all(toStop);
      changed = toStop.length > 0;
    }

    // 更新配置：servers、enabled、disabledServers。路由方法实时读 this.options，
    // 所以新 server 会在下次 getClients() 时被发现并懒启动；被移除的 server 已在上面停掉。
    this.options.servers = next.servers;
    this.options.enabled = next.enabled;
    this.options.disabledServers = next.disabledServers;

    // 配置变化后广播一次状态（listStatuses 会反映新的 server 列表和 enabled 状态）。
    if (changed || removedIds.length > 0 || prevEnabled !== nextEnabled) {
      this.broadcastStatus();
      changed = true;
    }

    return changed;
  }

  /**
   * 通知所有 listener 配置已变化，触发全量状态重广播。
   *
   * lsp.ts 里注册的 onStatus 回调是 `() => broadcastWith(mgr)` 形式——忽略 view 参数，
   * 拿到任何状态变化都会重新拉 listStatuses() 做全量广播。所以这里只需触发一次，
   * 不必为每个 server 各发一次（否则会重复广播 N 份相同快照）。
   */
  private broadcastStatus(): void {
    const firstView = this.listStatuses()[0];
    if (firstView) {
      this.listeners.onStatus?.(firstView);
      for (const l of this.extraListeners) l.onStatus?.(firstView);
    }
  }

  /** 关闭所有 client（runtime 退出/配置 reload 时调用）。 */
  async dispose(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.shutdown().catch(() => undefined)));
    this.clients.clear();
  }
}
