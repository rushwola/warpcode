/**
 * Runtime MCP Facade。
 *
 * 与 config.ts 同理：src/mcp/ 是内核模块，入口层（CLI/VSCode）不能直接 import。
 * 所有 MCP 管理面操作收口在本文件——形态参考 sessions.ts / config.ts：
 *
 * - **配置/状态写操作**（trust/untrust/enable/disable/add/remove）：纯函数，读写
 *   `.warpcode/warpcode.jsonc` / `.warpcode/local/mcp-trust.json` / `mcp-state.json`，
 *   不需要活 runtime，也不要求 model 已配置（CLI 在 bootstrap 之外也能用）。
 * - **活连接操作**（list 实时状态 / connect / call / auth / resources）：经
 *   {@link openMcpController} 构造一个独立的 McpRegistry（不经 AgentRuntime，因此
 *   不需要 model/API key），用完必须 close()。VSCode 面板则用其 runtime 内已有的
 *   registry，不另开控制器。
 *
 * 边界：entrypoints → src/runtime/mcp.ts（本文件）→ src/mcp/。
 */
import { loadConfig } from "../config/loader.js";
import { updateConfigField } from "./config.js";
import { createWorkspace } from "../workspace/workspace.js";
import { ToolRegistry } from "../tools/registry.js";
import { McpRegistry } from "../mcp/registry.js";
import type { McpServerHandle, McpToolDescriptor, McpResourceDescriptor } from "../mcp/types.js";
import type { ToolResult } from "../tools/types.js";
import {
  readStateFile,
  writeStateFile,
  enableServer,
  disableServer,
  getServerState,
} from "../mcp/state.js";
import {
  readTrustFile,
  writeTrustFile,
  trustServer,
  untrustServer,
  isTrusted,
} from "../mcp/trust.js";
import type { OAuthHostServices } from "../mcp/oauth/host-services.js";
import type { ResolvedMcpServerConfig, McpServerConfig } from "../config/types.js";

// re-export：入口层（CLI parser 等）需要声明/传递 server 配置，但不能直接 import src/config。
export type { McpServerConfig };

/** 单个 server 的只读配置视图（供 list 展示，不泄漏内部 resolved 细节）。 */
export type McpServerSummary = {
  id: string;
  transport: "stdio" | "http";
  enabled: boolean;
  trusted: boolean;
  source: string;
  /** stdio: command；http: url。 */
  endpoint: string;
  /** 本机禁用原因（仅当 enabled=false）。 */
  disabledReason?: "manual" | "denied";
};

// ── 配置/状态只读 ──────────────────────────────────────────────────────

/**
 * 列出配置中声明的所有 MCP server 及其信任/启用状态（不发起连接）。
 * 用于 CLI `mcp list` 和 VSCode 面板的初始渲染。
 */
export function listMcpServerConfigs(workspace: string): McpServerSummary[] {
  const config = loadConfig({ cwd: workspace, quiet: true });
  const trust = readTrustFile(workspace);
  const state = readStateFile(workspace);
  return Object.values(config.mcp.servers).map((server) => {
    const localState = getServerState(state, server.id);
    const enabled = server.enabled && (localState?.enabled !== false);
    return {
      id: server.id,
      transport: server.transport,
      enabled,
      trusted: isTrusted(server, trust),
      source: server.source,
      endpoint: server.transport === "stdio" ? server.command : server.url,
      ...(localState ? { disabledReason: localState.reason } : {}),
    };
  });
}

// ── 配置/状态写入 ──────────────────────────────────────────────────────

/** 新增/覆盖一个 MCP server 定义（写项目级 warpcode.jsonc，保留注释）。 */
export function addMcpServer(
  workspace: string,
  id: string,
  server: McpServerConfig,
  options: { global?: boolean } = {},
): void {
  const scope = options.global ? "global" : "project";
  updateConfigField(workspace, scope, ["mcp", "servers", id], server);
}

/** 删除一个 MCP server 定义（从 jsonc 移除）。 */
export function removeMcpServer(
  workspace: string,
  id: string,
  options: { global?: boolean } = {},
): void {
  const scope = options.global ? "global" : "project";
  updateConfigField(workspace, scope, ["mcp", "servers", id], undefined);
}

/** 设置本机启用/禁用（写 .warpcode/local/mcp-state.json，不影响可提交的 jsonc）。 */
export function setMcpServerEnabled(
  workspace: string,
  id: string,
  enabled: boolean,
  reason: "manual" | "denied" = "manual",
): void {
  let state = readStateFile(workspace);
  state = enabled ? enableServer(state, id) : disableServer(state, id, reason, new Date());
  writeStateFile(workspace, state);
}

/**
 * 信任一个项目级 server（写 mcp-trust.json，含配置指纹）。
 * 下次启动指纹匹配即免审批。全局 server 预信任，调用本函数无副作用。
 */
export function trustMcpServer(workspace: string, id: string): void {
  const config = loadConfig({ cwd: workspace, quiet: true });
  const server = config.mcp.servers[id];
  if (!server) throw new Error(`Unknown MCP server: ${id}`);
  if (server.source === "global-jsonc") return; // 全局 server 预信任
  const next = trustServer(server, readTrustFile(workspace), new Date());
  writeTrustFile(workspace, next);
}

/** 撤销信任（删除信任条目）；不存在时幂等。 */
export function untrustMcpServer(workspace: string, id: string): void {
  writeTrustFile(workspace, untrustServer(id, readTrustFile(workspace)));
}

// ── 活连接控制器（CLI 无头命令用）────────────────────────────────────────

/**
 * 一个独立于 AgentRuntime 的 MCP 连接控制器。
 *
 * CLI `mcp call/auth/resources` 不启动整个 agent（不需要 model/key），只用这一个
 * registry 发起连接。VSCode 面板复用 runtime 内的 registry，不通过本控制器。
 */
export type McpController = {
  registry: McpRegistry;
  /** 关闭所有 server 连接。 */
  close(): Promise<void>;
};

/**
 * 构造并启动一个独立 MCP 控制器。
 *
 * @param connectTimeoutMs 等待每个 connect-intent server 进入终态的最长时间
 * （stdio 握手 + tools/list 通常很快；给 CLI 一个可预期的等待上限）。
 */
export async function openMcpController(
  workspace: string,
  options: { hostServices?: OAuthHostServices; connectTimeoutMs?: number } = {},
): Promise<McpController> {
  const config = loadConfig({ cwd: workspace, quiet: true });
  const ws = createWorkspace(workspace);
  // v1.0 常驻化后 registry 不再直接持有 ToolRegistry；CLI 控制器是一次性使用，
  // attach 一个本地空注册表承接工具投影，close 时先 detach 再 dispose。
  const tools = new ToolRegistry();
  const registry = new McpRegistry(
    ws,
    config.mcp.runtime,
    config.mcp.servers,
    undefined,
    options.hostServices,
  );
  const attachment = registry.attach(tools);
  void registry.start();

  // 等待所有 intent==="connect" 的 server 进入终态（connected/failed/needs-auth/...），
  // 最多等 connectTimeoutMs。不阻塞：超时即返回当前状态，CLI 命令据此渲染/报错。
  const timeout = options.connectTimeoutMs ?? 8_000;
  await waitForConnectionsSettled(registry, timeout);

  return {
    registry,
    close: async () => {
      attachment.detach();
      await registry.dispose();
    },
  };
}

function waitForConnectionsSettled(registry: McpRegistry, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = (): void => {
      const pending = registry.listServers().some((h) => h.status === "pending" || h.status === "connecting");
      if (!pending || Date.now() >= deadline) {
        resolve();
        return;
      }
      setTimeout(check, 100);
    };
    check();
  });
}

// ── 活连接操作（委托给 registry）─────────────────────────────────────────

export function listMcpServers(controller: McpController): McpServerHandle[] {
  return controller.registry.listServers();
}

export function isMcpConnected(controller: McpController, id: string): boolean {
  return controller.registry.isConnected(id);
}

export async function connectMcpServer(controller: McpController, id: string): Promise<void> {
  await controller.registry.connectServer(id);
}

export async function disconnectMcpServer(controller: McpController, id: string): Promise<void> {
  await controller.registry.disconnectServer(id);
}

export async function reconnectMcpServer(controller: McpController, id: string): Promise<void> {
  await controller.registry.connectServer(id);
}

/** 触发某个 needs-auth server 的 OAuth 浏览器授权；成功后自动重连。 */
export async function triggerMcpAuth(
  controller: McpController,
  id: string,
  signal?: AbortSignal,
): Promise<{ authUrl: string }> {
  return controller.registry.triggerAuth(id, signal);
}

/** 直接调用某个已连接 server 的工具（CLI 调试用）。 */
export async function callMcpTool(
  controller: McpController,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  return controller.registry.callTool(serverId, toolName, args, signal);
}

export async function listMcpResources(
  controller: McpController,
  serverId?: string,
  signal?: AbortSignal,
): Promise<Array<{ serverId: string; resources: McpResourceDescriptor[] }>> {
  return controller.registry.listServerResources(serverId, signal);
}

/** 列出某（或所有）已连接 server 当前投影的工具。 */
export function listMcpTools(
  controller: McpController,
  serverId?: string,
): Array<{ serverId: string; tools: McpToolDescriptor[] }> {
  const servers = serverId ? [serverId] : controller.registry.listServers().map((s) => s.id);
  return servers.map((sid) => ({
    serverId: sid,
    tools: controller.registry.listServerTools(sid),
  }));
}
