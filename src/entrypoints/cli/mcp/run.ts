/**
 * `warpcode mcp` 子命令执行器（无头）。
 *
 * 所有 MCP 操作经 runtime/mcp facade（入口层不直接 import src/mcp/）。
 * 需要活连接的命令（list/call/auth/resources/tools）通过 openMcpController 起一个
 * 独立 registry（不需要 model/API key），用完关闭。
 *
 * 返回进程退出码（0 成功 / 1 失败）。
 */
import {
  addMcpServer,
  callMcpTool,
  connectMcpServer,
  listMcpResources,
  listMcpServerConfigs,
  listMcpServers,
  listMcpTools,
  openMcpController,
  removeMcpServer,
  setMcpServerEnabled,
  triggerMcpAuth,
  trustMcpServer,
  untrustMcpServer,
  type McpController,
} from "../../../runtime/index.js";
import { MCP_CLI_USAGE } from "./commands.js";
import type { McpSubcommand } from "./parser.js";

export async function runMcpCommand(command: McpSubcommand): Promise<number> {
  if (command.type === "unknown") {
    console.error(`error: ${command.reason}`);
    console.error(MCP_CLI_USAGE.usage);
    return 1;
  }

  switch (command.type) {
    case "list":
      return await runList(command.cwd, command.json);

    case "tools":
      return await runTools(command.cwd, command.id, command.json);

    case "resources":
      return await runResources(command.cwd, command.id, command.json);

    case "add":
      addMcpServer(command.cwd, command.id, command.server, { global: command.global });
      console.log(`Added MCP server "${command.id}" (${command.server.transport}). Restart to connect.`);
      return 0;

    case "remove":
      removeMcpServer(command.cwd, command.id, { global: command.global });
      console.log(`Removed MCP server "${command.id}". Restart to apply.`);
      return 0;

    case "enable":
      setMcpServerEnabled(command.cwd, command.id, true);
      console.log(`Enabled MCP server "${command.id}".`);
      return 0;

    case "disable":
      setMcpServerEnabled(command.cwd, command.id, false);
      console.log(`Disabled MCP server "${command.id}".`);
      return 0;

    case "trust":
      trustMcpServer(command.cwd, command.id);
      console.log(`Trusted MCP server "${command.id}".`);
      return 0;

    case "untrust":
      untrustMcpServer(command.cwd, command.id);
      console.log(`Untrusted MCP server "${command.id}".`);
      return 0;

    case "auth":
      return await runAuth(command.cwd, command.id);

    case "call":
      return await runCall(command.cwd, command.id, command.tool, command.input, command.timeoutMs);
  }
}

async function withController<T>(
  cwd: string,
  fn: (controller: McpController) => Promise<T>,
): Promise<T> {
  const controller = await openMcpController(cwd);
  try {
    return await fn(controller);
  } finally {
    await controller.close();
  }
}

async function runList(cwd: string, asJson: boolean): Promise<number> {
  // 配置视图（信任/启用）始终可得；再叠加实时连接状态。
  const configs = listMcpServerConfigs(cwd);
  if (configs.length === 0) {
    if (asJson) console.log("[]");
    else console.log("No MCP servers configured. Add one with `warpcode mcp add`.");
    return 0;
  }

  const live = new Map<string, string>();
  try {
    await withController(cwd, async (controller) => {
      for (const s of listMcpServers(controller)) live.set(s.id, s.status);
    });
  } catch {
    // 连不上不阻塞配置列表展示。
  }

  if (asJson) {
    console.log(JSON.stringify(configs.map((c) => ({ ...c, status: live.get(c.id) ?? "unknown" })), null, 2));
    return 0;
  }

  for (const c of configs) {
    const status = live.get(c.id) ?? "unknown";
    const trust = c.trusted ? "trusted" : "untrusted";
    const enabled = c.enabled ? "enabled" : `disabled(${c.disabledReason ?? "manual"})`;
    console.log(
      `${c.id.padEnd(18)} ${c.transport.padEnd(6)} ${status.padEnd(14)} ${enabled.padEnd(18)} ${trust}  ${c.endpoint}`,
    );
  }
  return 0;
}

async function runTools(cwd: string, id: string | undefined, asJson: boolean): Promise<number> {
  return withController(cwd, async (controller) => {
    const groups = listMcpTools(controller, id);
    if (asJson) {
      console.log(JSON.stringify(groups, null, 2));
      return 0;
    }
    let any = false;
    for (const group of groups) {
      if (group.tools.length === 0) continue;
      any = true;
      console.log(`# ${group.serverId} (${group.tools.length})`);
      for (const t of group.tools) {
        const desc = (t.description ?? "").split("\n")[0]!.slice(0, 80);
        console.log(`  ${t.name.padEnd(32)} ${desc}`);
      }
    }
    if (!any) console.log(id ? `No tools for "${id}" (is it connected?).` : "No tools from connected servers.");
    return 0;
  });
}

async function runResources(cwd: string, id: string | undefined, asJson: boolean): Promise<number> {
  return withController(cwd, async (controller) => {
    const groups = await listMcpResources(controller, id);
    if (asJson) {
      console.log(JSON.stringify(groups, null, 2));
      return 0;
    }
    let any = false;
    for (const group of groups) {
      if (group.resources.length === 0) continue;
      any = true;
      console.log(`# ${group.serverId} (${group.resources.length})`);
      for (const r of group.resources) {
        const desc = (r.description ?? "").split("\n")[0]!.slice(0, 80);
        console.log(`  ${r.uri.padEnd(48)} ${r.name ?? ""} ${desc}`.trimEnd());
      }
    }
    if (!any) console.log("No resources from connected servers.");
    return 0;
  });
}

async function runAuth(cwd: string, id: string): Promise<number> {
  return withController(cwd, async (controller) => {
    // 确保 server 至少进入 needs-auth/connected 终态。
    if (!controller.registry.getServer(id)) {
      console.error(`Unknown MCP server: ${id}`);
      return 1;
    }
    try {
      const result = await triggerMcpAuth(controller, id);
      console.log("OAuth flow completed. Reconnecting...");
      if (result.authUrl) console.log(`(If the browser did not open, authorize at: ${result.authUrl})`);
      return 0;
    } catch (err) {
      console.error(`OAuth failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  });
}

async function runCall(
  cwd: string,
  id: string,
  tool: string,
  input: Record<string, unknown>,
  timeoutMs: number | undefined,
): Promise<number> {
  return withController(cwd, async (controller) => {
    if (!controller.registry.isConnected(id)) {
      // 尝试显式连接一次（list 等待可能已连上；这里兜底）。
      try {
        await connectMcpServer(controller, id);
      } catch (err) {
        console.error(`Cannot connect to "${id}": ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }
    const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
    try {
      const result = await callMcpTool(controller, id, tool, input, signal);
      if (result.isError) process.exitCode = 1;
      console.log(result.content);
      return result.isError ? 1 : 0;
    } catch (err) {
      console.error(`Tool call failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  });
}
