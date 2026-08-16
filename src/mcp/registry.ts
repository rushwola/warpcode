/**
 * McpRegistry：MCP server 编排中心（spec §6）。
 *
 * v1.0 架构：**常驻服务，可跨多个 runtime 复用**。
 * - 拥有连接/握手/OAuth/工具目录缓存/信任状态，生命周期与宿主进程一致（VSCode 激活即建，
 *   CLI 每次命令自建自闭），不再绑定单个 runtime/会话。
 * - **不直接持有任何 ToolRegistry**。runtime 启动时把自己的工具注册表 `attach()` 进来，
 *   本类把已连接的工具从缓存投影进去；runtime 关闭时 `detach()` 清空。同一时刻可有 0..N
 *   个附件（VSCode 实际 0/1，多附件支持是为正确性与 CLI 独立路径）。
 * - 连接事件经 `McpRegistryListeners` fan-out 给所有附件；另支持一个"全局监听者"
 *   （`setGlobalListeners`），供没有 runtime 时的 UI（MCP 面板/常驻服务 facade）订阅状态。
 * - 工具投影后注册进**各附件的 ToolRegistry**，成为普通 ToolDefinition，走 ToolExecutor →
 *   PermissionGate → 事件 → session log → AbortSignal 同一主干，不新增执行路径。
 *
 * 它同时实现多个窄接口供不同层消费：
 * - ToolSearchIndex：tool_search 检索所有 deferred 工具（服务级共享）；
 * - McpResourceToolBackend：resource 元工具列/读资源（服务级共享）。
 * 而 McpPromptSource（每轮自适应阈值）是**每个附件各自一份**，因为阈值要读该附件自己的
 * ToolRegistry 工具总数，不能共享。
 */
import type { ResolvedMcpServerConfig, McpRuntimeConfig } from "../config/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ToolDefinition, ToolResult } from "../tools/types.js";
import type { Workspace } from "../workspace/types.js";
import { McpClient } from "./client.js";
import { normalizeToolCallResult } from "./call/tool.js";
import { decideDeferral } from "./adaptive.js";
import { diffToolLists, isToolDiffEmpty } from "./discovery/diff.js";
import { parseToolList } from "./discovery/tools.js";
import { ResourceCatalog } from "./discovery/resources.js";
import { allocateUniquePrefix, normalizeServerName } from "./normalize.js";
import { createMcpToolDefinition } from "./projection.js";
import { sanitizeUnicode } from "./redaction.js";
import { readStateFile, writeStateFile, getServerState, enableServer, disableServer } from "./state.js";
import { readTrustFile, writeTrustFile, isTrusted, trustServer, untrustServer } from "./trust.js";
import { resolveServerIntent, type ServerIntent } from "./intent.js";
import { createTransport as defaultCreateTransport } from "./transport/factory.js";
import { McpError } from "./errors.js";
import type { Transport } from "./transport/types.js";
import {
  type McpInitializeResult,
  type McpReadResourceResult,
  type McpResourceDescriptor,
  type McpServerHandle,
  type McpToolDescriptor,
} from "./types.js";
import type { ToolSearchEntry, ToolSearchIndex } from "./search.js";
import type { McpPromptSource, McpInjectionInput } from "../prompt/mcp-section.js";
import type { McpResourceToolBackend } from "../tools/mcp-resource-tools.js";
import { createToolSearchTool } from "../tools/tool-search-tool.js";
import { createMcpResourceTools } from "../tools/mcp-resource-tools.js";
import { McpOAuthManager } from "./oauth/flow.js";
import type { OAuthHostServices } from "./oauth/host-services.js";
import { hasBearerChallenge } from "./oauth/challenge.js";
import { clearOAuthToken } from "./oauth/token-store.js";
import {
  normalizeElicitationRequest,
  toMcpElicitationResult,
  type ElicitationAnswer,
  type NormalizedElicitation,
} from "./elicitation.js";

/** server 进入 connected 后持有的活动连接状态。 */
type ConnectedServer = {
  client: McpClient;
  initializeResult: McpInitializeResult;
  /** 当前已投影进各附件 ToolRegistry 的工具（用于 list_changed diff + attach 重放）。 */
  tools: McpToolDescriptor[];
};

/**
 * registry 向上层（AgentRuntime / 常驻 UI）上报状态变化的窄接口。
 *
 * 所有回调都是"观察性"的，不返回值、不参与控制流，保证 mcp/ 不被 runtime 反向依赖。
 * 唯一例外是 onElicitation 的 respond 回调——它是单次应答，fan-out 时用 resolved 守卫
 * 保证只生效一次。
 */
export interface McpRegistryListeners {
  onServerStatus?(handle: McpServerHandle): void;
  onToolsDiscovered?(serverId: string, tools: McpToolDescriptor[]): void;
  onToolProgress?(serverId: string, toolName: string, data: unknown): void;
  onError?(serverId: string, error: unknown): void;
  onAuthRequired?(serverId: string, detail: { reason: string; authUrl?: string; oauth?: boolean }): void;
  /**
   * server 请求表单输入。request 已规范化（title/message/fields）；UI 收集后用
   * ElicitationAnswer 调 respond，由 registry 按字段类型 coerce 成协议响应。
   */
  onElicitation?(
    serverId: string,
    request: NormalizedElicitation,
    respond: (answer: ElicitationAnswer) => void,
  ): void;
}

/**
 * 一个 runtime 与常驻 registry 之间的"附件"：绑定该 runtime 自己的 ToolRegistry。
 *
 * - promptSource 喂给 assembler，每轮按本附件的工具总数算自适应延迟阈值；
 * - setListeners 挂 runtime 的事件桥接；
 * - detach() 把本服务投影进该 tools 的所有 MCP 工具/元工具清空（服务连接不受影响）。
 */
export interface McpAttachment {
  /** 绑定到本附件 ToolRegistry 的 MCP prompt 数据源（assembler 每轮调用）。 */
  readonly promptSource: McpPromptSource;
  /** 注入/替换状态监听者（AgentRuntime 构造后挂事件桥）。 */
  setListeners(listeners: McpRegistryListeners): void;
  /** 卸载：从绑定的 ToolRegistry 移除所有 MCP 工具/元工具。不关闭服务连接。 */
  detach(): void;
}

/** 单条 server instructions 的截断上限（spec §12：单 server 8KB）。 */
const MAX_INSTRUCTION_CHARS = 8 * 1024;

/** 三个常驻 MCP 元工具的名字，detach 时按名注销（它们不带 mcp__ 前缀）。 */
const META_TOOL_NAMES = ["tool_search", "mcp_list_resources", "mcp_read_resource"] as const;

export class McpRegistry implements ToolSearchIndex, McpResourceToolBackend {
  private readonly handles = new Map<string, McpServerHandle>();
  private readonly connected = new Map<string, ConnectedServer>();
  private readonly resourceCatalog = new ResourceCatalog();
  /** server id → 规范化前缀（mcp__<prefix>），注销时按此前缀批量清理。 */
  private readonly prefixes = new Map<string, string>();

  private readonly oauth: McpOAuthManager;

  /**
   * 每个 server 的连接代号（generation）。connectServer 开始时记下自己的代号，
   * 每次 await 后比对：若代号已变（期间被 disconnect/禁用/reload），就放弃应用握手结果，
   * 避免"禁用时正在连接，握手回来又把状态覆盖回 connected/failed"的竞态。
   */
  private readonly connectGeneration = new Map<string, number>();

  /**
   * 本进程生命周期内被临时信任的 server id 集合（信任卡片选了"仅此会话"）。
   * 不落盘：进程结束即失效，下次启动仍需审批。与持久化信任（mcp-trust.json）正交，
   * 仅影响本进程内 connectServer 是否被允许——start() 时此集合为空。
   */
  private readonly sessionTrusted = new Set<string>();

  /** 当前已 attach 的 runtime 工具注册表（0..N）。所有工具投影 fan-out 到这里。 */
  private readonly attachments = new Set<McpAttachmentImpl>();
  /**
   * 全局监听者（无 runtime 时供常驻 UI/facade 订阅）。与附件监听者一起被 fan-out。
   * VSCode 里 MCP 面板在 runtime 未启动时靠它拿实时状态。
   */
  private globalListeners: McpRegistryListeners = {};

  constructor(
    private readonly workspace: Workspace,
    private runtimeConfig: McpRuntimeConfig,
    private servers: Record<string, ResolvedMcpServerConfig>,
    /**
     * 传输工厂（默认走 transport/factory.ts）。抽成可注入参数只为测试：单测可传一个
     * 内存假 Transport，无需真的 spawn 子进程或起 HTTP server。
     */
    private readonly createTransport: (server: ResolvedMcpServerConfig, workspaceRoot: string, extraHeaders?: Record<string, string>) => Transport = defaultCreateTransport,
    /**
     * 宿主服务（Step 15 OAuth）：入口层注入回调接收器（VSCode 用 registerUriHandler，
     * CLI 用本地 HTTP）和浏览器打开器。不提供时用默认的本地 HTTP + 系统浏览器。
     */
    hostServices: OAuthHostServices = {},
  ) {
    this.oauth = new McpOAuthManager(hostServices);
  }

  // ── 附件管理（runtime ↔ 常驻服务）──────────────────────────────────────

  /**
   * 把一个 ToolRegistry  attach 到本服务：
   * - 注册三个常驻元工具（tool_search + resource 列/读）；
   * - 把当前**已连接** server 的缓存工具立即投影进去（无需重新握手）；
   * - 给当前 needs-auth server 挂上 authenticate 占位工具。
   *
   * 必须在宿主构建静态 system prompt 之前调用——元工具注册后 priority=52 MCP 教育段
   * 才会开关。返回的附件供 AgentRuntime 挂事件监听和取 promptSource。
   */
  attach(tools: ToolRegistry): McpAttachment {
    const attachment = new McpAttachmentImpl(tools, this);
    this.attachments.add(attachment);

    // 元工具：服务级索引/后端就是 this，元工具本身不持有连接状态。
    tools.register(createToolSearchTool(this));
    for (const meta of createMcpResourceTools(this)) tools.register(meta);

    // 重放当前目录状态：已连接工具投影、needs-auth 占位。
    for (const [id, connected] of this.connected) {
      const handle = this.handles.get(id);
      if (handle) this.projectTools(tools, handle, connected.tools);
    }
    for (const handle of this.handles.values()) {
      if (handle.status === "needs-auth") this.projectAuthPlaceholder(tools, handle);
    }
    return attachment;
  }

  /** 注入/替换全局监听者（传 {} 清空）。无 runtime 时 UI 经此订阅状态。 */
  setGlobalListeners(listeners: McpRegistryListeners): void {
    this.globalListeners = listeners;
  }

  /** 对所有附件 + 全局监听者 fan-out 一个观察性事件。 */
  private forEachListener(fn: (l: McpRegistryListeners) => void): void {
    fn(this.globalListeners);
    for (const attachment of this.attachments) fn(attachment.listeners);
  }

  /** 对所有附件的 ToolRegistry 执行一次投影变更。无附件时为空操作（目录状态仍在缓存里）。 */
  private projectToAll(mut: (tools: ToolRegistry) => void): void {
    for (const attachment of this.attachments) mut(attachment.tools);
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────

  /**
   * 启动：读取信任/本机状态，为每个配置 server 建 handle，对 intent==="connect" 的
   * server 异步发起连接（不 await，不阻塞 ready；失败只改该 handle 状态，不影响其他）。
   * 幂等：已建过 handle 的 server 不重复处理（reloadServers 负责增量）。
   */
  async start(): Promise<void> {
    const trust = readTrustFile(this.workspace.root);
    const state = readStateFile(this.workspace.root);
    const takenPrefixes = new Set<string>();
    // 已分配的前缀也占用（reload 后 restart 的场景保持稳定）。
    for (const prefix of this.prefixes.values()) takenPrefixes.add(prefix.slice("mcp__".length));

    for (const [id, config] of Object.entries(this.servers)) {
      if (this.handles.has(id)) continue;
      const normalizedName = allocateUniquePrefix(normalizeServerName(id), takenPrefixes);
      this.prefixes.set(id, `mcp__${normalizedName}`);
      const handle: McpServerHandle = { id, normalizedName, config, status: "pending" };
      this.handles.set(id, handle);
      this.applyInitialIntent(handle, resolveServerIntent(config, trust, state), state);
    }
  }

  /**
   * 按初始 intent 设置 handle 状态并（对 connect）异步发起连接。
   * 抽出来供 start() 和 reloadServers() 的新增 server 复用同一套判定。
   */
  private applyInitialIntent(handle: McpServerHandle, intent: ServerIntent, state: ReturnType<typeof readStateFile>): void {
    switch (intent) {
      case "connect":
        handle.status = "connecting";
        this.emitStatus(handle);
        void this.connectServer(handle.id).catch((err) => this.notifyError(handle.id, err));
        break;
      case "untrusted":
        handle.status = "untrusted";
        this.emitStatus(handle);
        break;
      case "denied":
        handle.status = "denied";
        handle.reason = "denied";
        this.emitStatus(handle);
        break;
      case "disabled":
        handle.status = "disabled";
        handle.reason = getServerState(state, handle.id)?.reason ?? "manual";
        this.emitStatus(handle);
        break;
    }
  }

  /**
   * 配置热增删（不掐未变更的连接）。常驻服务在 mcp 段配置写入后调用。
   * - removed：断开并删 handle/前缀；
   * - added：建 handle，按信任/本机状态决定是否连接；
   * - changed（解析后的配置深比较不等）：更新配置，旧连接若存在则关闭，按新 intent 重连/置态；
   * - unchanged：保持现有连接不动（这是热重载的核心收益）。
   */
  async reloadServers(
    newServers: Record<string, ResolvedMcpServerConfig>,
    newRuntimeConfig?: McpRuntimeConfig,
  ): Promise<void> {
    if (newRuntimeConfig) this.runtimeConfig = newRuntimeConfig;

    const trust = readTrustFile(this.workspace.root);
    const state = readStateFile(this.workspace.root);

    // 已分配的规范化前缀集合，新增 server 在此基础上继续分配（避免与不变的 server 撞前缀）。
    const takenPrefixes = new Set<string>();
    for (const prefix of this.prefixes.values()) takenPrefixes.add(prefix.slice("mcp__".length));

    // removed：新配置里没有的 id。
    for (const id of [...this.handles.keys()]) {
      if (!(id in newServers)) await this.removeServer(id);
    }

    for (const [id, config] of Object.entries(newServers)) {
      const existing = this.handles.get(id);
      this.servers[id] = config;
      if (!existing) {
        // added
        const normalizedName = allocateUniquePrefix(normalizeServerName(id), takenPrefixes);
        this.prefixes.set(id, `mcp__${normalizedName}`);
        const handle: McpServerHandle = { id, normalizedName, config, status: "pending" };
        this.handles.set(id, handle);
        this.applyInitialIntent(handle, resolveServerIntent(config, trust, state), state);
      } else if (!serverConfigsEqual(existing.config, config)) {
        // changed：配置变了，关掉旧连接再按新 intent 处理。
        existing.config = config;
        if (this.connected.has(id)) {
          this.unprojectTools(id);
          await this.connected.get(id)!.client.close();
          this.connected.delete(id);
        }
        const intent = resolveServerIntent(config, trust, state);
        if (intent === "connect") {
          await this.connectServer(id);
        } else {
          // 复位错误信息，按新 intent 置态（disabled/denied/untrusted）。
          existing.error = undefined;
          this.applyInitialIntent(existing, intent, state);
        }
      }
    }
  }

  /** 移除一个 server（reload removed 用）：断开连接、从所有附件注销投影、删 handle/前缀。 */
  private async removeServer(id: string): Promise<void> {
    this.connectGeneration.set(id, (this.connectGeneration.get(id) ?? 0) + 1);
    if (this.connected.has(id)) {
      this.unprojectTools(id);
      await this.connected.get(id)!.client.close();
      this.connected.delete(id);
    } else {
      const prefix = this.prefixes.get(id);
      if (prefix) this.projectToAll((tools) => tools.unregisterByPrefix(prefix));
    }
    this.handles.delete(id);
    this.prefixes.delete(id);
  }

  /** 关闭所有连接并清空附件投影。常驻服务随扩展 deactivate / CLI 命令结束调用。 */
  async dispose(): Promise<void> {
    await Promise.allSettled(
      [...this.connected.values()].map((c) => c.client.close()),
    );
    this.connected.clear();
    for (const attachment of [...this.attachments]) attachment.detach();
    this.handles.clear();
    this.prefixes.clear();
  }

  // ── 状态查询 ──────────────────────────────────────────────────────────

  listServers(): McpServerHandle[] {
    return [...this.handles.values()];
  }

  getServer(id: string): McpServerHandle | undefined {
    return this.handles.get(id);
  }

  isConnected(id: string): boolean {
    return this.connected.has(id);
  }

  /** 返回某 server 当前已投影的工具描述符（未连接返回空数组）。CLI/面板展示用。 */
  listServerTools(id: string): McpToolDescriptor[] {
    return this.connected.get(id)?.tools ?? [];
  }

  /**
   * 反查一个投影后的工具全名（mcp__<normalized>__<tool>）属于哪个 server。
   * 按最长前缀匹配，避免 normalizedName 含下划线时误切（normalizedName 可含 _）。
   * 供 UI 给工具卡片打 server badge / destructive 红框用；非 MCP 工具返回 undefined。
   */
  resolveTool(fullName: string):
    | { serverId: string; normalizedName: string; tool: McpToolDescriptor }
    | undefined {
    if (!fullName.startsWith("mcp__")) return undefined;
    // 遍历所有前缀，找能匹配出 `mcp__<prefix>__<tool>` 的最长 prefix。
    let best: { serverId: string; normalizedName: string; toolName: string; prefixLen: number } | undefined;
    for (const [serverId, prefix] of this.prefixes) {
      if (fullName.startsWith(`${prefix}__`)) {
        const toolName = fullName.slice(prefix.length + 2);
        // 选最长前缀，避免 "mcp__a" 误匹配属于 "mcp__a_b" server 的工具。
        if (!best || prefix.length > best.prefixLen) {
          best = { serverId, normalizedName: prefix.slice("mcp__".length), toolName, prefixLen: prefix.length };
        }
      }
    }
    if (!best) return undefined;
    const tool = this.listServerTools(best.serverId).find((t) => t.name === best!.toolName);
    if (!tool) return undefined;
    return { serverId: best.serverId, normalizedName: best.normalizedName, tool };
  }

  // ── 连接管理 ──────────────────────────────────────────────────────────

  /**
   * 建立（或重建）一个 server 的连接：transport → McpClient → 握手 → tools/list →
   * 投影注册到所有附件。调用方负责把 handle.status 先置为 connecting。
   */
  async connectServer(id: string): Promise<void> {
    const handle = this.handles.get(id);
    if (!handle) throw new Error(`Unknown MCP server: ${id}`);

    // 已连接则先拆旧连接（reconnect 语义）。
    if (this.connected.has(id)) {
      this.unprojectTools(id);
      await this.connected.get(id)!.client.close();
      this.connected.delete(id);
    }

    handle.status = "connecting";
    handle.error = undefined;
    this.emitStatus(handle);

    // 本次连接的代号：断开/禁用会让代号 +1，使后续 await 回来时能识别自己已失效。
    const myGeneration = (this.connectGeneration.get(id) ?? 0) + 1;
    this.connectGeneration.set(id, myGeneration);
    const isStale = () => this.connectGeneration.get(id) !== myGeneration;

    // OAuth：若 server 具备 oauth 能力（显式配置或上次握手经 Bearer challenge 合成），
    // 先取一个有效 Bearer 令牌（命中缓存直接用，临近过期则静默 refresh）。没有令牌时
    // 不带 Authorization 头连接，让握手的 401 把状态转成 needs-auth 并挂上 authenticate
    // 占位工具（由用户/UI 显式触发授权）。
    const extraHeaders: Record<string, string> = {};
    let sentToken = false;
    if (handle.config.transport === "http" && handle.config.oauth) {
      try {
        const header = await this.oauth.getAuthHeader(handle.config);
        if (header) {
          extraHeaders.Authorization = header;
          sentToken = true;
        }
      } catch (err) {
        // refresh 失败：旧令牌已清，按无令牌继续——握手会 401 转 needs-auth。
        this.notifyError(id, err);
      }
    }

    const transport = this.createTransport(handle.config, this.workspace.root, extraHeaders);
    // clientInfo 告知 server 对端是谁（协议要求 initialize.clientInfo）。
    const client = new McpClient(transport, {
      clientInfo: { name: "warpcode", version: "1.0" },
    });

    try {
      this.configureReverseHandlers(id, client);
      // 反向 handler 必须在握手期就就位（server 可能在 initialized 后立刻发 roots/list）。
      client.setNotificationHandlers({
        toolsListChanged: () => void this.refreshTools(id).catch((err) => this.notifyError(id, err)),
        resourcesListChanged: () => this.resourceCatalog.invalidate(id),
      });

      const initializeResult = await client.start();
      // 握手期间可能被禁用/断开（代号递增）；若已失效，关掉这次连接并退出，
      // 不要把状态覆盖回 connected，也不要投影工具。
      if (isStale()) {
        void transport.close();
        this.unprojectTools(id);
        await client.close();
        return;
      }

      // 握手成功：清掉可能残留的 authenticate 占位工具（needs-auth → connected）。
      this.projectToAll((tools) => tools.unregister(`mcp__${handle.normalizedName}__authenticate`));

      // listTools 返回线路原始 tools，统一过 parseToolList 清洗 + 归类。
      const tools = parseToolList(await client.listTools());
      if (isStale()) {
        void transport.close();
        await client.close();
        return;
      }

      // 投影并注册到所有附件的 ToolRegistry。caller 就是本 registry（callTool 按 serverId 路由）。
      this.projectToAll((t) => this.projectTools(t, handle, tools));

      this.connected.set(id, { client, initializeResult, tools });

      handle.status = "connected";
      handle.error = undefined;
      this.emitStatus(handle);
      this.forEachListener((l) => l.onToolsDiscovered?.(id, tools));
    } catch (err) {
      void transport.close();
      // 握手期间被禁用/断开/拒绝（generation 已被推进）：丢弃本次迟到的结果，
      // 不覆盖终态，也不重新注册占位工具。
      if (isStale()) return;
      // 我们带了令牌却仍收到 401：令牌已被吊销/失效（invalid_token，RFC 6750）。
      // 先清掉本地存储的坏令牌，否则下次 getAuthHeader 会再次把它带上、再次 401，
      // 形成死循环；清除后 mapConnectError 挂占位工具，重新授权拿全新令牌。
      if (sentToken && err instanceof McpError && err.kind === "auth") {
        if (handle.config.transport === "http") clearOAuthToken(handle.id);
      }
      this.mapConnectError(handle, err);
      this.emitStatus(handle);
      this.notifyError(id, err);
    }
  }

  async disconnectServer(id: string): Promise<void> {
    // 让任何正在进行的 connectServer 握手失效（await 回来时检测到代号变化即放弃应用结果）。
    this.connectGeneration.set(id, (this.connectGeneration.get(id) ?? 0) + 1);
    const connected = this.connected.get(id);
    const handle = this.handles.get(id);
    if (connected) {
      this.unprojectTools(id);
      await connected.client.close();
      this.connected.delete(id);
    } else if (handle) {
      // 非 connected 状态（needs-auth / failed / connecting...）下也可能残留投影工具，
      // 最典型的是 needs-auth 时挂的 `mcp__<server>__authenticate` 占位工具。
      const prefix = this.prefixes.get(id);
      if (prefix) this.projectToAll((tools) => tools.unregisterByPrefix(prefix));
    }
    if (handle) {
      handle.status = "disabled";
      handle.reason = "manual";
      this.emitStatus(handle);
    }
  }

  /**
   * 重连所有处于 failed 状态的 server（面板 Refresh 按钮用）。
   *
   * 刻意不触碰其他终态：
   * - connected / connecting：已连上或正在连，刷新不应打断；
   * - needs-auth：需用户走 OAuth，自动重连只会再吃一个 401；
   * - untrusted / denied：需用户显式信任；
   * - disabled：用户手动关了。
   *
   * 连接在后台异步进行，每个 server 独立 catch，不影响其他；状态变化经事件透出。
   * 返回被触发重连的 server id 列表，供 UI 给即时反馈。
   */
  refreshFailed(): string[] {
    const ids: string[] = [];
    for (const handle of this.handles.values()) {
      if (handle.status === "failed") {
        ids.push(handle.id);
        void this.connectServer(handle.id).catch((err) => this.notifyError(handle.id, err));
      }
    }
    return ids;
  }

  /**
   * 用户点面板 Refresh：重连所有可恢复的 server（failed + 已连接），重新握手并拉取
   * tools/list。与 refreshFailed 的区别：refreshFailed 只补连 failed（静默、用于启动后
   * 自愈）；这里是用户主动要"刷新全部"，需要给即时反馈——
   * - connected：先关掉旧 client 再重连，可恢复"握手成功但 tools/list 异常/为 0"的僵死连接
   *   （如某些远程 server initialize 回了但 tools 没投影）；
   * - failed：直接重连；
   * - needs-auth / untrusted / denied / disabled：跳过（需用户先授权/信任/启用，自动重连无意义）；
   * - connecting：跳过（已有在途连接，connectGeneration 会保证终态正确）。
   * 返回被触发重连的 id 列表，供 UI 反馈。
   */
  refreshAll(): string[] {
    const ids: string[] = [];
    for (const handle of this.handles.values()) {
      if (handle.status === "failed") {
        ids.push(handle.id);
        void this.connectServer(handle.id).catch((err) => this.notifyError(handle.id, err));
      } else if (handle.status === "connected") {
        ids.push(handle.id);
        // connectServer 内部会 bump generation、关掉旧 client 并清理投影后重连。
        void this.connectServer(handle.id).catch((err) => this.notifyError(handle.id, err));
      }
    }
    return ids;
  }

  /**
   * 仅本进程信任一个 server（不落盘）。UI 在信任卡片选"仅此会话"时调用，随后
   * 调 connectServer 建立连接。sessionTrusted 不参与 start() 的 intent 判定
   * （那时集合为空），只作为"已被用户当场放行"的内存标记，供 UI/审计查询。
   */
  trustForSession(id: string): void {
    this.sessionTrusted.add(id);
  }

  /** 信任卡片选"拒绝"后把 handle 置为 denied（本机状态已由调用方落盘为 denied）。 */
  markDenied(id: string): void {
    const handle = this.handles.get(id);
    if (!handle) return;
    this.sessionTrusted.delete(id);
    // 让在飞的连接失效，并清理该 server 的所有投影工具（connected 时 unprojectTools，
    // 非 connected 时清 needs-auth 的 authenticate 占位工具等）。
    this.connectGeneration.set(id, (this.connectGeneration.get(id) ?? 0) + 1);
    if (this.connected.has(id)) {
      this.unprojectTools(id);
    } else {
      const prefix = this.prefixes.get(id);
      if (prefix) this.projectToAll((tools) => tools.unregisterByPrefix(prefix));
    }
    handle.status = "denied";
    handle.reason = "denied";
    this.emitStatus(handle);
  }

  /** 把连接级错误通知给所有监听者（集中一处，便于后台 catch 调用）。 */
  private notifyError(serverId: string, err: unknown): void {
    this.forEachListener((l) => l.onError?.(serverId, err));
  }

  /** 把连接级错误映射为 handle 状态（auth → needs-auth，其余 → failed）。 */
  private mapConnectError(handle: McpServerHandle, err: unknown): void {
    if (err instanceof McpError && err.kind === "auth") {
      handle.status = "needs-auth";
      // 判定该 server 是否走 OAuth：
      //  1. 配置里显式写了 oauth 段（含 oauth:{} 强制开关）；或
      //  2. 401/403 响应带 `WWW-Authenticate: Bearer ...`（RFC 9728），server 隐式
      //     声明自己受 OAuth 保护——标准远程 MCP（Linear/Notion 等）通常只靠这个信号。
      // 命中第 2 种时合成一个空 oauth 配置挂到 handle 上，后续 getAuthHeader/authorize
      // /重连就能与显式 oauth 走同一条路径（令牌经 RFC 8414 .well-known 自动发现获取）。
      const oauthCapable = this.ensureOAuth(handle, err.authChallenge);
      if (oauthCapable) {
        this.registerAuthPlaceholder(handle);
      }
      // 否则是纯静态头 401（配错了 Authorization 头）：只标 needs-auth 提示修配置，
      // 不挂占位工具、不弹浏览器授权（无法确定授权服务器）。
      // authUrl 在 triggerAuth() 真正发起授权时才生成（要先起回调监听）。
      this.forEachListener((l) => l.onAuthRequired?.(handle.id, {
        reason: err.message,
        oauth: oauthCapable,
      }));
      // 非 OAuth 的 HTTP 401：没有可发现的授权服务器，提示用户改静态头配置而不是干等。
      handle.error = !oauthCapable && handle.config.transport === "http"
        ? `${err instanceof Error ? err.message : String(err)} (no OAuth advertised — check the server's headers/Authorization config, or add an "oauth" block)`
        : (err instanceof Error ? err.message : String(err));
    } else {
      handle.status = "failed";
      handle.error = err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * 判定一个 HTTP handle 是否具备 OAuth 能力。
   *
   * - 显式 oauth 段（含空对象 `oauth:{}`）直接视为具备；
   * - 否则若 401 带 Bearer challenge，就地合成一个空 oauth 配置（触发运行时自动发现），
   *   并返回 true；
   * - stdio / 无 challenge 返回 false。
   *
   * 合成的 oauth 配置只存在于内存 handle（不回写配置文件）：授权成功后令牌落 auth.json，
   * 重连时 getAuthHeader 读令牌、authorize 凭 server.url 做 .well-known 发现，无需持久化。
   */
  private ensureOAuth(
    handle: McpServerHandle,
    challenge: string | undefined,
  ): boolean {
    if (handle.config.transport !== "http") return false;
    if (handle.config.oauth) return true;
    if (hasBearerChallenge(challenge)) {
      handle.config = { ...handle.config, oauth: {} };
      return true;
    }
    return false;
  }

  /**
   * 注册 needs-auth 占位工具 `mcp__<server>__authenticate` 到所有附件。
   *
   * 模型调用它（或 UI 调 triggerAuth）即发起 OAuth PKCE 浏览器授权，成功后重连。
   * 占位工具不投影真实 server 能力（此时连接尚未建立），本身只读、无破坏性。
   * 无附件时为 no-op：没有 runtime 即没有模型，授权由 UI 经 triggerAuth 发起。
   */
  private registerAuthPlaceholder(handle: McpServerHandle): void {
    this.projectToAll((tools) => this.projectAuthPlaceholder(tools, handle));
  }

  /** 向单个 ToolRegistry 投影 authenticate 占位工具。 */
  private projectAuthPlaceholder(tools: ToolRegistry, handle: McpServerHandle): void {
    const name = `mcp__${handle.normalizedName}__authenticate`;
    const def: ToolDefinition = {
      name,
      description: `Authenticate with the MCP server "${handle.id}" via OAuth. Opens a browser for login, then reconnects automatically.`,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      isReadOnly: true,
      isConcurrencySafe: false,
      mcpServerId: handle.id,
      run: async (_input, context) => {
        try {
          const result = await this.oauth.authorize(handle.config, context?.signal);
          // 授权成功：后台重连（不 await 工具返回，避免模型等待握手；重连状态经事件透出）。
          void this.connectServer(handle.id).catch((e) => this.notifyError(handle.id, e));
          return {
            content: `Authentication started with ${handle.id}. ${result.authUrl ? `If the browser did not open, visit: ${result.authUrl}` : ""}`,
          };
        } catch (err) {
          return {
            content: `Authentication with ${handle.id} failed: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      },
    };
    tools.unregister(name);
    tools.register(def);
  }

  /**
   * 由 UI/CLI 显式触发某个 needs-auth server 的 OAuth 授权（模型也可经占位工具触发）。
   * 成功后自动重连；返回 authorize 结果（含 authUrl，供 UI 展示/复制）。
   */
  async triggerAuth(id: string, signal?: AbortSignal): Promise<{ authUrl: string }> {
    const handle = this.handles.get(id);
    if (!handle) throw new Error(`Unknown MCP server: ${id}`);
    if (handle.config.transport !== "http" || !handle.config.oauth) {
      throw new Error(`Server "${id}" does not use OAuth.`);
    }
    const result = await this.oauth.authorize(handle.config, signal);
    // 记录审计：授权已成功（令牌已落盘），接下来重连。
    void this.connectServer(id).catch((e) => this.notifyError(id, e));
    return { authUrl: result.authUrl };
  }

  /** 配置 server→client 反向请求（roots/list、elicitation/create）。 */
  private configureReverseHandlers(id: string, client: McpClient): void {
    client.setReverseHandlers({
      // roots/list：把 workspace 根作为唯一 root 暴露给 server（file:// URI）。
      rootsList: async () => ({
        roots: [
          {
            uri: this.workspaceRootFileUri(),
            name: "workspace",
          },
        ],
      }),
      // elicitation/create：先把 requestedSchema 规范化（类型降级 + Unicode 清洗），
      // 再经 onElicitation 交给 UI；UI 回 ElicitationAnswer 后按字段类型 coerce 成
      // 协议响应。没有监听者或中断时立刻 cancel，不让 server 悬挂。
      // 多监听者（附件 + 全局）时用 resolved 守卫：第一个响应生效，其余忽略。
      elicitationCreate: async (request, signal) => {
        if (signal?.aborted) return { action: "cancel" };
        const normalized = normalizeElicitationRequest(request);
        let hasHandler = false;
        this.forEachListener((l) => {
          if (l.onElicitation) hasHandler = true;
        });
        if (!hasHandler) return { action: "cancel" };
        const answer = await new Promise<ElicitationAnswer>((resolve) => {
          let resolved = false;
          const respond = (ans: ElicitationAnswer) => {
            if (resolved) return;
            resolved = true;
            resolve(ans);
          };
          this.forEachListener((l) => l.onElicitation?.(id, normalized, respond));
        });
        return toMcpElicitationResult(normalized.fields, answer);
      },
    });
  }

  private workspaceRootFileUri(): string {
    const root = this.workspace.root.replace(/\\/g, "/");
    return root.startsWith("/") ? `file://${root}` : `file:///${root}`;
  }

  // ── 工具发现刷新（tools/list_changed）──────────────────────────────────

  private async refreshTools(id: string): Promise<void> {
    const connected = this.connected.get(id);
    const handle = this.handles.get(id);
    if (!connected || !handle) return;

    const next = parseToolList(await connected.client.listTools());
    const diff = diffToolLists(connected.tools, next);
    if (isToolDiffEmpty(diff)) return;

    // 最小改动：注销 removed/changed 的旧投影，注册 added/changed 的新投影（fan-out 到所有附件）。
    this.projectToAll((tools) => {
      const unproject = (tool: McpToolDescriptor) => {
        tools.unregister(`mcp__${handle.normalizedName}__${tool.name}`);
      };
      diff.removed.forEach(unproject);
      diff.changed.forEach(unproject);
      for (const tool of [...diff.added, ...diff.changed]) {
        const def = createMcpToolDefinition(
          { id: handle.id, normalizedName: handle.normalizedName },
          tool,
          { callTool: (sid, name, args, sig) => this.callTool(sid, name, args, sig) },
        );
        tools.register(def);
      }
    });

    connected.tools = next;
    this.forEachListener((l) => l.onToolsDiscovered?.(id, next));
  }

  /** 把一组工具投影进单个 ToolRegistry（attach 重放 + 新连接投影共用）。 */
  private projectTools(
    tools: ToolRegistry,
    handle: McpServerHandle,
    serverTools: McpToolDescriptor[],
  ): void {
    const caller = { callTool: (sid: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) => this.callTool(sid, name, args, signal) };
    for (const tool of serverTools) {
      const def = createMcpToolDefinition(
        { id: handle.id, normalizedName: handle.normalizedName },
        tool,
        caller,
      );
      // 同名（reconnect/list_changed 后重复注册）先注销再注册，避免 "already registered"。
      tools.unregister(def.name);
      tools.register(def);
    }
  }

  /** 注销某 server 的所有投影工具（断连/移除时），fan-out 到所有附件。 */
  private unprojectTools(id: string): void {
    const prefix = this.prefixes.get(id);
    if (prefix) this.projectToAll((tools) => tools.unregisterByPrefix(prefix));
    const connected = this.connected.get(id);
    if (connected) connected.tools = [];
  }

  // ── McpToolCaller：投影工具的 run() 回调 ───────────────────────────────

  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const connected = this.connected.get(serverId);
    if (!connected) {
      return {
        content: `Error: MCP server "${serverId}" is not connected.`,
        isError: true,
      };
    }
    const raw = await connected.client.callTool(
      toolName,
      args,
      signal,
      (data) => this.forEachListener((l) => l.onToolProgress?.(serverId, toolName, data)),
    );
    return normalizeToolCallResult(raw, serverId);
  }

  // ── ToolSearchIndex：tool_search 检索所有 deferred MCP 工具 ────────────

  searchEntries(): ToolSearchEntry[] {
    const entries: ToolSearchEntry[] = [];
    for (const [id, connected] of this.connected) {
      const handle = this.handles.get(id)!;
      for (const tool of connected.tools) {
        if (tool.alwaysLoad) continue; // 常驻工具不进搜索索引（已在 tools 数组里）
        entries.push({
          fullName: `mcp__${handle.normalizedName}__${tool.name}`,
          description: tool.description,
          searchHint: tool.searchHint,
          inputSchema: tool.inputSchema,
          alwaysLoad: false,
        });
      }
    }
    return entries;
  }

  // ── McpPromptSource：每个附件各算一份（自适应阈值依赖各自工具总数）──────

  /**
   * 为指定附件的 ToolRegistry 计算本轮 MCP 注入。
   *
   * 这是附件 promptSource.buildInjection 的实现：totalToolCount 取**该附件**注册表的
   * 工具数（内置 + MCP），因此多个 runtime 各自独立判定是否启用 deferred，互不干扰。
   */
  buildInjectionFor(tools: ToolRegistry, sessionLoaded: Set<string>): {
    effectiveLoaded: Set<string>;
    injection: McpInjectionInput;
  } {
    const allDeferrable: ToolSearchEntry[] = [];
    const allDeferrableNames = new Set<string>();
    for (const entry of this.searchEntries()) {
      allDeferrable.push(entry);
      allDeferrableNames.add(entry.fullName);
    }

    // totalToolCount = 注册表里所有工具（内置 + MCP，含 alwaysLoad），与菜单长度一致。
    const totalToolCount = tools.list().length;
    const decision = decideDeferral(allDeferrable, totalToolCount, this.runtimeConfig);

    if (!decision.defer) {
      // 全量实体化：把所有可延迟工具名加入有效导出集合，延迟清单为空。
      return {
        effectiveLoaded: new Set(allDeferrableNames),
        injection: { deferredEntries: [], instructions: this.getInstructionsBlock() },
      };
    }

    // 延迟模式：有效导出 = 会话已加载集合，但容错剔除注册表已不存在的名字
    // （server 在会话中途被禁用/崩溃并 unregister 了投影工具，loadedSet 可能残留）。
    // ToolRegistry.toLlmToolDefinitions 自身也会跳过这类名字（它只遍历注册表里的工具），
    // 这里再过滤一次让 effectiveLoaded 成为"真实存在且已加载"的准确集合，便于上层断言与日志。
    const effectiveLoaded = new Set<string>();
    for (const name of sessionLoaded) {
      if (allDeferrableNames.has(name)) effectiveLoaded.add(name);
    }
    // 延迟清单 = 尚未加载的可延迟工具（已加载/alwaysLoad 不列）。
    const deferredEntries = allDeferrable.filter((e) => !effectiveLoaded.has(e.fullName));
    return {
      effectiveLoaded,
      injection: { deferredEntries, instructions: this.getInstructionsBlock() },
    };
  }

  /** 拼接各已连接 server 的 instructions（单条截断 8KB，清洗）。Step 12。 */
  private getInstructionsBlock(): string {
    const blocks: string[] = [];
    for (const [id, connected] of this.connected) {
      const raw = connected.initializeResult.instructions;
      if (!raw || !raw.trim()) continue;
      const cleaned = sanitizeUnicode(raw).slice(0, MAX_INSTRUCTION_CHARS);
      blocks.push(`### ${id}\n${cleaned}`);
    }
    return blocks.join("\n\n");
  }

  // ── McpResourceToolBackend ─────────────────────────────────────────────

  listResourceServers(): Array<{ id: string; normalizedName: string }> {
    return [...this.connected.keys()].map((id) => ({
      id,
      normalizedName: this.handles.get(id)!.normalizedName,
    }));
  }

  async listServerResources(
    serverId: string | undefined,
    signal?: AbortSignal,
  ): Promise<Array<{ serverId: string; resources: McpResourceDescriptor[] }>> {
    if (serverId) {
      const connected = this.connected.get(serverId);
      if (!connected) return [{ serverId, resources: [] }];
      const resources = await this.resourceCatalog.get(
        serverId,
        (sig) => connected.client.listResources(sig),
        { signal },
      );
      return [{ serverId, resources }];
    }
    const groups = await Promise.all(
      [...this.connected.entries()].map(async ([id, c]) => ({
        serverId: id,
        resources: await this.resourceCatalog.get(id, (sig) => c.client.listResources(sig), { signal }),
      })),
    );
    return groups;
  }

  async readServerResource(
    serverId: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<McpReadResourceResult> {
    const connected = this.connected.get(serverId);
    if (!connected) throw new Error(`MCP server "${serverId}" is not connected.`);
    return connected.client.readResource(uri, signal);
  }

  // ── 信任 / 启用状态操作（委托给 trust/state 文件，再刷新 handle）─────────

  async trustServerAndConnect(id: string): Promise<void> {
    const handle = this.handles.get(id);
    if (!handle) throw new Error(`Unknown MCP server: ${id}`);
    const trust = readTrustFile(this.workspace.root);
    // trustServer 直接吃 resolved config（带 id），内部算指纹 + 审计冗余。
    const nextTrust = trustServer(handle.config, trust, new Date());
    writeTrustFile(this.workspace.root, nextTrust);
    // 信任后若处于待审批/被拒状态，就发起连接（disabled 需先 enable）。
    if (handle.status === "untrusted" || handle.status === "denied") {
      await this.connectServer(id);
    }
  }

  async untrustServer(id: string): Promise<void> {
    const trust = readTrustFile(this.workspace.root);
    const nextTrust = untrustServer(id, trust);
    writeTrustFile(this.workspace.root, nextTrust);
    if (this.connected.has(id)) await this.disconnectServer(id);
    const handle = this.handles.get(id);
    if (handle) {
      handle.status = "untrusted";
      handle.reason = undefined;
      this.emitStatus(handle);
    }
  }

  async setEnabled(id: string, enabled: boolean, reason: "manual" | "denied" = "manual"): Promise<void> {
    let state = readStateFile(this.workspace.root);
    if (enabled) {
      state = enableServer(state, id);
    } else {
      state = disableServer(state, id, reason, new Date());
    }
    writeStateFile(this.workspace.root, state);

    if (enabled) {
      // 重新启用：若已信任则连接，否则回到 untrusted 待审批。
      const handle = this.handles.get(id);
      if (!handle) return;
      if (isTrusted(handle.config, readTrustFile(this.workspace.root))) {
        await this.connectServer(id);
      } else {
        handle.status = "untrusted";
        this.emitStatus(handle);
      }
    } else if (this.connected.has(id)) {
      await this.disconnectServer(id);
    }
  }

  private emitStatus(handle: McpServerHandle): void {
    this.forEachListener((l) => l.onServerStatus?.(handle));
  }
}

/**
 * McpRegistry.attach() 返回的附件实现。
 *
 * 持有该 runtime 的 ToolRegistry 和一份监听者 bag；promptSource 是绑定到该 tools 的
 * McpPromptSource（自适应阈值读自己的工具总数）。detach 清空投影但不影响服务连接。
 */
class McpAttachmentImpl implements McpAttachment {
  listeners: McpRegistryListeners = {};
  readonly promptSource: McpPromptSource;
  private detached = false;

  constructor(
    readonly tools: ToolRegistry,
    private readonly registry: McpRegistry,
  ) {
    this.promptSource = {
      buildInjection: (sessionLoaded) => this.registry.buildInjectionFor(this.tools, sessionLoaded),
    };
  }

  setListeners(listeners: McpRegistryListeners): void {
    this.listeners = listeners;
  }

  detach(): void {
    if (this.detached) return;
    this.detached = true;
    // 清空本服务投影进该 tools 的所有东西：三个元工具 + 每个 server 前缀（mcp__<name>__）。
    // 注意不能用 unregisterByPrefix("mcp__")——它会拼成 "mcp____"（双下划线）匹配不到任何
    // 工具；该方法的契约是吃"server 前缀"（mcp__<name>），故按已分配前缀逐个注销。
    for (const name of META_TOOL_NAMES) this.tools.unregister(name);
    // 每个 server 的工具前缀是 mcp__<normalizedName>；unregisterByPrefix 再补一个 "__" 边界，
    // 故这里喂 normalizedName 前缀（不含尾部 __），逐个清空该 server 投影进本附件的工具。
    for (const handle of this.registry.listServers()) {
      this.tools.unregisterByPrefix(`mcp__${handle.normalizedName}`);
    }
  }
}

/**
 * 两个已解析 MCP server 配置是否语义相等。
 *
 * 用于 reloadServers 判定"changed"。配置经 loader 插值/补默认后都是纯 JSON 数据
 * （字符串/数组/字符串记录），用稳定 JSON 串比较即可；键顺序由同一 loader 产出，稳定。
 * oauth 段可能为空对象 {}，也按字面比较（从无到有算 changed，需重连）。
 */
function serverConfigsEqual(
  a: ResolvedMcpServerConfig,
  b: ResolvedMcpServerConfig,
): boolean {
  return stableStringify(a) === stableStringify(b);
}

/** 按键排序的 JSON 串，消除对象键顺序差异。数组保持顺序。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(",")}}`;
}
