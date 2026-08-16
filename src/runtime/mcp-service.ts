/**
 * MCP 常驻服务 facade（v1.0）。
 *
 * 这是入口层（VSCode 扩展）在**没有 runtime/会话**时访问 MCP 的唯一合法路径：
 * - 扩展激活即 `createMcpService()` 并 `start()`，连接受信 server（无需配置 model，
 *   不产生会话）；MCP 面板经 `subscribe()` 拿实时状态、经管理方法操作连接/OAuth。
 * - 真正发消息创建 runtime 时，把同一个服务句柄透传给 `createRuntime({ mcpService })`，
 *   runtime 会 attach 到这个常驻服务、把已连接工具投影进自己的 ToolRegistry（不重连）。
 * - runtime 关闭只 detach，不掐连接；扩展 deactivate 才 `stop()`。
 *
 * 边界：entrypoints → 本文件（src/runtime/）→ src/mcp/，与 config.ts/mcp.ts 同形态。
 * 入口层不直接接触 McpRegistry 内核类型。
 */
import { loadConfig } from "../config/loader.js";
import { createWorkspace } from "../workspace/workspace.js";
import { McpRegistry, type McpRegistryListeners } from "../mcp/registry.js";
import type { McpServerHandle, McpToolDescriptor } from "../mcp/types.js";
import type { McpServerView } from "./types.js";
import { setMcpServerEnabled as persistEnabled } from "./mcp.js";
import type { OAuthHostServices } from "../mcp/oauth/host-services.js";

/** 面板快照：脱敏 server 视图 + 当前工具描述符。与 runtime.listMcpServers() 同构。 */
export type McpServersSnapshot = Array<{
  server: McpServerView;
  tools: McpToolDescriptor[];
}>;

/**
 * MCP 常驻服务的公共句柄（入口层可见）。
 *
 * 连接/OAuth/信任管理方法与 AgentRuntime 上同名方法语义一致；`subscribe` 在没有 runtime
 * 时也能推送状态变化。`getInternalRegistry` 仅供 createRuntime 透传，入口层不要调用。
 */
export interface McpService {
  /** 启动：加载配置，为受信+启用 server 发起连接（可重复调用，幂等）。 */
  start(): Promise<void>;
  /** 关闭所有连接（扩展 deactivate / CLI 结束调用）。 */
  stop(): Promise<void>;
  /** 重读 loadConfig，热增删 mcp.servers：新增的连、删除的断、不变的连接保留。 */
  reloadFromConfig(): Promise<void>;

  /** 订阅状态/工具变化；回调立即收到一次当前快照。返回 unsubscribe。 */
  subscribe(cb: (snapshot: McpServersSnapshot) => void): () => void;

  /** 当前快照（脱敏视图 + 工具清单）。 */
  list(): McpServersSnapshot;
  hasServers(): boolean;

  connect(id: string): Promise<void>;
  disconnect(id: string): Promise<void>;
  enable(id: string): Promise<void>;
  disable(id: string): Promise<void>;
  /** scope: "persist" 落盘信任；"session" 仅本进程。 */
  trust(id: string, scope: "persist" | "session"): Promise<void>;
  deny(id: string): Promise<void>;
  authenticate(id: string, signal?: AbortSignal): Promise<{ authUrl: string }>;
  /** 重连所有 failed server，返回被触发的 id 列表。 */
  refreshFailed(): string[];
  /** 用户主动刷新：重连 failed + 已连接 server（重新握手/拉工具），返回被触发的 id 列表。 */
  refreshAll(): string[];

  /**
   * 内部：取出内核 registry 供 createRuntime attach。
   * 入口层不要调用——它会破坏分层，只在 runtime 包内部使用。
   */
  getInternalRegistry(): McpRegistry;
}

/**
 * 创建一个 MCP 常驻服务。
 *
 * 只调 loadConfig（不解析 model），故未配模型也能连接/OAuth。构造后需显式 start()。
 */
export function createMcpService(
  cwd: string,
  hostServices: OAuthHostServices = {},
): McpService {
  const workspace = createWorkspace(cwd);

  // 初次加载配置；无 server 时仍建一个 registry（hasServers()=false，attach 安全）。
  const initialConfig = loadConfig({ cwd, quiet: true });
  const registry = new McpRegistry(
    workspace,
    initialConfig.mcp.runtime,
    initialConfig.mcp.servers,
    undefined,
    hostServices,
  );

  let started = false;

  const snapshot = (): McpServersSnapshot =>
    registry.listServers().map((handle) => ({
      server: toServerView(handle, registry),
      tools: registry.listServerTools(handle.id),
    }));

  // 多播订阅者：registry 是单监听者模型，这里桥成多播，供面板/UI 订阅。
  const subscribers = new Set<(s: McpServersSnapshot) => void>();
  const broadcast = () => {
    const snap = snapshot();
    for (const cb of subscribers) cb(snap);
  };
  const registryListeners: McpRegistryListeners = {
    onServerStatus: broadcast,
    onToolsDiscovered: broadcast,
    onError: broadcast,
    onAuthRequired: broadcast,
  };
  // 全局监听者：即使没有 runtime attach 也能收到事件（常驻 UI 的数据来源）。
  registry.setGlobalListeners(registryListeners);

  return {
    async start() {
      if (started) return;
      started = true;
      await registry.start();
      broadcast();
    },

    async stop() {
      await registry.dispose();
    },

    async reloadFromConfig() {
      const config = loadConfig({ cwd, quiet: true });
      await registry.reloadServers(config.mcp.servers, config.mcp.runtime);
      broadcast();
    },

    subscribe(cb) {
      subscribers.add(cb);
      // 立即推一次当前快照（可能还没 start/连接完，面板据此渲染真实状态）。
      cb(snapshot());
      return () => subscribers.delete(cb);
    },

    list: snapshot,
    // 只以 registry 当前句柄数为准——initialConfig 在 reloadFromConfig 后会过时。
    hasServers: () => registry.listServers().length > 0,

    connect: (id) => registry.connectServer(id),
    disconnect: (id) => registry.disconnectServer(id),
    enable: (id) => registry.setEnabled(id, true),
    disable: (id) => persistAndDisable(registry, cwd, id),
    trust: (id, scope) => persistAndTrust(registry, cwd, id, scope),
    deny: (id) => persistAndDeny(registry, cwd, id),
    authenticate: (id, signal) => registry.triggerAuth(id, signal),
    refreshFailed: () => registry.refreshFailed(),
    refreshAll: () => registry.refreshAll(),

    getInternalRegistry: () => registry,
  };
}

/** 落盘 manual 禁用并断开（与 AgentRuntime.disableMcpServer 同语义）。 */
async function persistAndDisable(registry: McpRegistry, cwd: string, id: string): Promise<void> {
  await registry.disconnectServer(id);
  persistEnabled(cwd, id, false, "manual");
}

/** 落盘拒绝：先断开，写 denied 本机状态，再把 handle 纠正为 denied。 */
async function persistAndDeny(registry: McpRegistry, cwd: string, id: string): Promise<void> {
  await registry.disconnectServer(id);
  persistEnabled(cwd, id, false, "denied");
  registry.markDenied(id);
}

/** 信任：persist 落盘信任并连接（registry.trustServerAndConnect 内部写 mcp-trust.json）；session 仅本进程放行并连接。 */
async function persistAndTrust(
  registry: McpRegistry,
  _cwd: string,
  id: string,
  scope: "persist" | "session",
): Promise<void> {
  if (scope === "persist") {
    await registry.trustServerAndConnect(id);
  } else {
    registry.trustForSession(id);
    await registry.connectServer(id);
  }
}

/** 把 handle 转成脱敏视图（与 AgentRuntime.toServerView 同形态，避免密钥泄漏）。 */
function toServerView(handle: McpServerHandle, registry: McpRegistry): McpServerView {
  const config = handle.config;
  return {
    id: handle.id,
    normalizedName: handle.normalizedName,
    transport: config.transport,
    status: handle.status,
    endpoint: config.transport === "stdio" ? config.command : config.url,
    source: config.source,
    toolCount: registry.listServerTools(handle.id).length,
    oauth: config.transport === "http" && Boolean(config.oauth),
    ...(handle.error ? { error: handle.error } : {}),
    ...(handle.reason ? { reason: handle.reason } : {}),
  };
}
