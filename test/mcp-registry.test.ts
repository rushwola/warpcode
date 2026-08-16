import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { McpRegistry, type McpRegistryListeners } from "../src/mcp/registry.js";
import type { Transport, TransportEvents, TransportCloseReason } from "../src/mcp/transport/types.js";
import type { JsonRpcMessage, JsonRpcRequest, JsonRpcNotification } from "../src/mcp/json-rpc.js";
import type { McpToolDescriptor } from "../src/mcp/types.js";
import { McpError } from "../src/mcp/errors.js";
import type { ResolvedMcpServerConfig, McpRuntimeConfig } from "../src/config/types.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createWorkspace } from "../src/workspace/workspace.js";
import { DEFAULT_MCP_RUNTIME } from "../src/config/types.js";

const tempDirs: string[] = [];
async function makeCwd(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-mcp-reg-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

type FakeServerSetup = {
  /** tools/list 线路原始结果（未 parseToolList）；可带 _meta。 */
  tools?: unknown[];
  instructions?: string;
  /** tools/call 时返回的文本（按工具名）。 */
  callReply?: Record<string, string>;
  /**
   * 若为 true，initialize 直接以 401 McpError(kind=auth) 失败（模拟远程 server
   * 未授权握手）；authChallenge 作为 WWW-Authenticate 头挂在 error 上。
   */
  unauthorized?: boolean;
  authChallenge?: string;
  /** 若为 true，initialize 以 transport 错误失败（模拟 spawn/网络失败，落到 failed 态）。 */
  failConnect?: boolean;
};

/**
 * 内存假 Transport：把 client 发来的 JSON-RPC 直接在进程内处理并回送响应，
 * 模拟一个最小可用的 MCP server（initialize / tools/list / tools/call / resources/list）。
 * 不 spawn 任何子进程，使 registry 的连接/投影/调用路径可单测。
 */
class FakeTransport implements Transport {
  private events: TransportEvents | null = null;
  closed = false;
  startCalled = false;
  /** 记录 client 发过的通知，供断言 initialized 等。 */
  notifications: JsonRpcNotification[] = [];
  /** 最近一次 tools/call 的参数，供断言。 */
  lastCall: { name: string; args: Record<string, unknown> } | null = null;
  /** 若为 true，在收到 notifications/initialized 后主动发 roots/list 并捕获响应。 */
  probeRoots = false;
  /** roots/list 响应结果（probeRoots 时填充）。 */
  rootsResult: unknown = null;
  private reverseId = 9000;

  constructor(private readonly setup: FakeServerSetup) {}

  async start(): Promise<void> {
    this.startCalled = true;
  }
  on(events: TransportEvents): void {
    this.events = events;
  }
  async send(message: JsonRpcMessage): Promise<void> {
    // 收到 client 回送的响应（对我们反向请求 roots/list 的应答）。
    if ("result" in message || "error" in message) {
      if ("result" in message) this.rootsResult = message.result;
      return;
    }
    if ("method" in message && !("id" in message)) {
      this.notifications.push(message as JsonRpcNotification);
      // 握手第二阶段完成后，主动探测 roots/list（server→client 反向请求）。
      if (this.probeRoots && message.method === "notifications/initialized") {
        queueMicrotask(() => {
          this.events?.onMessage({
            jsonrpc: "2.0",
            id: this.reverseId++,
            method: "roots/list",
          });
        });
      }
      return;
    }
    const req = message as JsonRpcRequest;
    // 模拟远程 OAuth server 的 401：initialize 直接以 auth 错误拒绝 send，
    // 并带 WWW-Authenticate challenge（与真实 HttpTransport 行为一致）。
    if (this.setup.unauthorized && req.method === "initialize") {
      throw new McpError(
        "MCP HTTP 401: authentication required",
        "auth",
        undefined,
        this.setup.authChallenge,
      );
    }
    // 模拟连接失败（spawn ENOENT / 网络错误）：落到 failed 态，供 Refresh 测试。
    if (this.setup.failConnect && req.method === "initialize") {
      throw new McpError("spawn fake-server ENOENT", "transport");
    }
    // 异步回送，模拟真实传输的非即时性。
    queueMicrotask(() => void this.respond(req));
  }
  async close(): Promise<void> {
    this.closed = true;
    this.events?.onClose({ reason: "closed" } as TransportCloseReason);
  }

  private async respond(req: JsonRpcRequest): Promise<void> {
    const params = (req.params ?? {}) as Record<string, unknown>;
    let result: unknown;
    switch (req.method) {
      case "initialize":
        result = {
          protocolVersion: "2025-06-18",
          serverInfo: { name: "fake", version: "1.0" },
          capabilities: { tools: { listChanged: true }, resources: {} },
          ...(this.setup.instructions ? { instructions: this.setup.instructions } : {}),
        };
        break;
      case "tools/list":
        result = { tools: this.setup.tools ?? [] };
        break;
      case "tools/call": {
        const name = String(params.name);
        this.lastCall = { name, args: (params.arguments as Record<string, unknown>) ?? {} };
        const text = this.setup.callReply?.[name] ?? `reply:${name}`;
        result = { content: [{ type: "text", text }] };
        break;
      }
      case "resources/list":
        result = { resources: [] };
        break;
      default:
        this.events?.onMessage({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        });
        return;
    }
    this.events?.onMessage({ jsonrpc: "2.0", id: req.id, result });
  }
}

function stdioServer(id: string, over: Partial<ResolvedMcpServerConfig> = {}): ResolvedMcpServerConfig {
  return {
    transport: "stdio",
    id,
    // 关键：source 设为 global-jsonc 以绕过信任审批（resolveServerIntent 直接 connect），
    // 让测试聚焦 registry 的连接/投影行为而不是信任流。
    source: "global-jsonc",
    command: "fake-server",
    args: [],
    env: {},
    enabled: true,
    ...over,
  } as ResolvedMcpServerConfig;
}

/** 全局预信任的 HTTP server（同样绕过信任审批，聚焦 401/OAuth 分支）。 */
function httpServer(
  id: string,
  oauth?: { clientId?: string; callbackPort?: number; authServerMetadataUrl?: string },
): ResolvedMcpServerConfig {
  return {
    transport: "http",
    id,
    source: "global-jsonc",
    url: `https://mcp.example.com/${id}`,
    headers: {},
    enabled: true,
    ...(oauth ? { oauth } : {}),
  } as ResolvedMcpServerConfig;
}

async function makeRegistry(
  servers: Record<string, ResolvedMcpServerConfig>,
  setup: FakeServerSetup,
  listeners: McpRegistryListeners = {},
  runtime: Partial<McpRuntimeConfig> = {},
  tweakTransport?: (t: FakeTransport) => void,
): Promise<{ registry: McpRegistry; tools: ToolRegistry; transports: FakeTransport[]; attachment: ReturnType<McpRegistry["attach"]> }> {
  const cwd = await makeCwd();
  const workspace = createWorkspace(cwd);
  const tools = new ToolRegistry();
  const transports: FakeTransport[] = [];
  // v1.0 常驻化：registry 不再在构造时持有 ToolRegistry/listeners，改为建后 attach。
  const registry = new McpRegistry(
    workspace,
    { ...DEFAULT_MCP_RUNTIME, ...runtime },
    servers,
    () => {
      const t = new FakeTransport(setup);
      tweakTransport?.(t);
      transports.push(t);
      return t;
    },
  );
  const attachment = registry.attach(tools);
  attachment.setListeners(listeners);
  return { registry, tools, transports, attachment };
}

// 注意：fake server 把这些作为 tools/list 的**线路原始**结果返回，parseToolList 从 _meta
// 读 alwaysLoad/searchHint，而不是顶层字段（真实 MCP server 也只通过 _meta 传递这些提示）。
const SIMPLE_TOOLS = [
  {
    name: "search_issues",
    description: "Search issues in the tracker",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    _meta: { "warpcode/searchHint": "find tickets bugs" },
  },
  {
    name: "ping",
    description: "Always loaded ping",
    inputSchema: { type: "object" },
    _meta: { "warpcode/alwaysLoad": true },
  },
];

describe("McpRegistry", () => {
  it("连接后把工具投影进 ToolRegistry，并发 onToolsDiscovered/onServerStatus", async () => {
    const discovered: string[][] = [];
    const statuses: string[] = [];
    const { registry, tools } = await makeRegistry(
      { gh: stdioServer("gh") },
      { tools: SIMPLE_TOOLS },
      {
        onToolsDiscovered: (_id, ts) => discovered.push(ts.map((t) => t.name)),
        onServerStatus: (h) => statuses.push(h.status),
      },
    );
    await registry.start();
    // 等异步连接完成：status 终态为 connected。
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));

    // 投影：deferred 工具 + alwaysLoad 工具都注册了；元工具未注册（在 bootstrap 注册，registry 不负责）。
    expect(tools.get("mcp__gh__search_issues")).toBeTruthy();
    expect(tools.get("mcp__gh__ping")).toBeTruthy();
    expect(discovered).toContainEqual(["search_issues", "ping"]);
    expect(statuses.at(-1)).toBe("connected");
    await registry.dispose();
  });

  it("投影工具的 run() 经 callTool 归一化回 untrusted 边界文本", async () => {
    const { registry, tools } = await makeRegistry(
      { gh: stdioServer("gh") },
      { tools: SIMPLE_TOOLS, callReply: { search_issues: "ISSUE-42 found" } },
    );
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));

    const tool = tools.get("mcp__gh__search_issues")!;
    const result = await tool.run!({ q: "bug" }, { signal: undefined } as never);
    expect(result.content).toContain("ISSUE-42 found");
    expect(result.content).toContain("begin untrusted MCP content");
    await registry.dispose();
  });

  it("searchEntries 只列非 alwaysLoad 工具", async () => {
    const { registry } = await makeRegistry({ gh: stdioServer("gh") }, { tools: SIMPLE_TOOLS });
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));

    const entries = registry.searchEntries();
    expect(entries.map((e) => e.fullName)).toEqual(["mcp__gh__search_issues"]);
    expect(entries[0].searchHint).toBe("find tickets bugs");
    await registry.dispose();
  });

  it("buildInjection 阈值宽松时全量实体化（effectiveLoaded 含全部 deferred 工具）", async () => {
    const { registry, attachment } = await makeRegistry(
      { gh: stdioServer("gh") },
      { tools: SIMPLE_TOOLS },
      {},
      { deferThreshold: -1, deferToolCountCap: -1 },
    );
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));

    // v1.0：buildInjection 已移到附件 promptSource（每附件按各自工具总数算阈值）。
    const { effectiveLoaded, injection } = attachment.promptSource.buildInjection(new Set());
    expect(effectiveLoaded.has("mcp__gh__search_issues")).toBe(true);
    expect(injection.deferredEntries).toHaveLength(0);
    await registry.dispose();
  });

  it("buildInjection 严格阈值下列出未加载的延迟工具", async () => {
    const { registry, attachment } = await makeRegistry(
      { gh: stdioServer("gh") },
      { tools: SIMPLE_TOOLS },
      {},
      { deferThreshold: 0, deferToolCountCap: -1 }, // 0 强制 defer
    );
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));

    const { effectiveLoaded, injection } = attachment.promptSource.buildInjection(new Set());
    expect(effectiveLoaded.has("mcp__gh__search_issues")).toBe(false);
    expect(injection.deferredEntries.map((e) => e.fullName)).toContain("mcp__gh__search_issues");
    await registry.dispose();
  });

  it("buildInjection 容错剔除 loadedSet 里已不在注册表的陈旧名字（Step 19）", async () => {
    const { registry, attachment } = await makeRegistry(
      { gh: stdioServer("gh") },
      { tools: SIMPLE_TOOLS },
      {},
      { deferThreshold: 0, deferToolCountCap: -1 }, // 强制延迟，走 effectiveLoaded 过滤分支
    );
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));

    // loadedSet 含一个真实已加载工具 + 一个随 server 注销而消失的陈旧名字。
    const sessionLoaded = new Set([
      "mcp__gh__search_issues",
      "mcp__vanished__gone",
    ]);
    const { effectiveLoaded, injection } = attachment.promptSource.buildInjection(sessionLoaded);

    // 真实工具保留。
    expect(effectiveLoaded.has("mcp__gh__search_issues")).toBe(true);
    // 陈旧名字被剔除，不会导出 schema，也不会出现在延迟清单里。
    expect(effectiveLoaded.has("mcp__vanished__gone")).toBe(false);
    expect(
      injection.deferredEntries.map((e) => e.fullName),
    ).not.toContain("mcp__vanished__gone");
    await registry.dispose();
  });

  it("instructions 经清洗拼入注入块", async () => {
    const { registry, attachment } = await makeRegistry(
      { gh: stdioServer("gh") },
      { tools: [], instructions: "Use gh for pull requests." },
      {},
      { deferThreshold: 0, deferToolCountCap: -1 },
    );
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));

    const { injection } = attachment.promptSource.buildInjection(new Set());
    expect(injection.instructions).toContain("Use gh for pull requests.");
    await registry.dispose();
  });

  it("disabled 配置的 server 不连接", async () => {
    const { registry, transports } = await makeRegistry(
      { off: stdioServer("off", { enabled: false }) },
      { tools: [] },
    );
    await registry.start();
    expect(registry.getServer("off")?.status).toBe("disabled");
    expect(transports).toHaveLength(0);
  });

  it("untrusted 项目级 server 初始为 untrusted，trustServerAndConnect 后连上", async () => {
    const cwd = await makeCwd();
    const workspace = createWorkspace(cwd);
    const tools = new ToolRegistry();
    let transport: FakeTransport | null = null;
    const registry = new McpRegistry(
      workspace,
      { ...DEFAULT_MCP_RUNTIME },
      { proj: stdioServer("proj", { source: "mcp-json" }) },
      () => {
        transport = new FakeTransport({ tools: SIMPLE_TOOLS });
        return transport;
      },
    );
    registry.attach(tools);
    await registry.start();
    expect(registry.getServer("proj")?.status).toBe("untrusted");
    expect(transport).toBeNull();

    await registry.trustServerAndConnect("proj");
    await vi.waitFor(() => expect(registry.getServer("proj")?.status).toBe("connected"));
    // 信任记录已落盘（.warpcode/local/mcp-trust.json）。
    const trustText = await readFile(path.join(cwd, ".warpcode", "local", "mcp-trust.json"), "utf8");
    expect(trustText).toContain("proj");
    await registry.dispose();
  });

  it("disconnectServer 注销该 server 的全部投影工具", async () => {
    const { registry, tools } = await makeRegistry({ gh: stdioServer("gh") }, { tools: SIMPLE_TOOLS });
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));
    expect(tools.get("mcp__gh__ping")).toBeTruthy();

    await registry.disconnectServer("gh");
    expect(registry.getServer("gh")?.status).toBe("disabled");
    expect(tools.get("mcp__gh__ping")).toBeUndefined();
    expect(tools.get("mcp__gh__search_issues")).toBeUndefined();
  });

  it("roots/list 反向请求返回 workspace 根的 file:// URI", async () => {
    const { registry, transports } = await makeRegistry(
      { fs: stdioServer("fs") },
      { tools: [] },
      {},
      {},
      // 让假 server 在 initialized 后主动发 roots/list，捕获 client 的应答。
      (t) => { t.probeRoots = true; },
    );
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("fs")?.status).toBe("connected"));
    await vi.waitFor(() => expect(transports[0].rootsResult).not.toBeNull());

    const roots = (transports[0].rootsResult as { roots: Array<{ uri: string; name: string }> }).roots;
    expect(roots).toHaveLength(1);
    expect(roots[0].uri).toMatch(/^file:\/\/\/.+$/);
    expect(roots[0].name).toBe("workspace");
    await registry.dispose();
  });

  it("401 带 Bearer WWW-Authenticate 时隐式启用 OAuth：needs-auth + 挂 authenticate 占位 + onAuthRequired.oauth=true", async () => {
    // 复现截图里的 Linear/Notion 场景：server 配置里没写 oauth 段，只在 401 时回
    // WWW-Authenticate: Bearer ...。registry 必须据此合成 oauth 能力并拉起浏览器授权。
    const challenge = 'Bearer resource_metadata="https://api.linear.com/.well-known/oauth-protected-resource"';
    const authDetails: Array<{ reason: string; oauth?: boolean }> = [];
    const { registry, tools } = await makeRegistry(
      { linear: httpServer("linear") },
      { unauthorized: true, authChallenge: challenge },
      { onAuthRequired: (_id, detail) => authDetails.push({ reason: detail.reason, oauth: detail.oauth }) },
    );
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("linear")?.status).toBe("needs-auth"));

    expect(registry.getServer("linear")?.config.transport).toBe("http");
    // 就地合成了空 oauth 配置（触发自动发现）。
    expect((registry.getServer("linear")?.config as { oauth?: unknown }).oauth).toEqual({});
    // 占位工具已注册，模型/UI 可触发授权。
    expect(tools.get("mcp__linear__authenticate")).toBeTruthy();
    expect(authDetails).toHaveLength(1);
    expect(authDetails[0].oauth).toBe(true);
    await registry.dispose();
  });

  it("401 不带 WWW-Authenticate 时只标 needs-auth，不挂占位、oauth=false（静态头配错场景）", async () => {
    const authDetails: Array<{ reason: string; oauth?: boolean }> = [];
    const { registry, tools } = await makeRegistry(
      { internal: httpServer("internal") },
      { unauthorized: true },
      { onAuthRequired: (_id, detail) => authDetails.push({ reason: detail.reason, oauth: detail.oauth }) },
    );
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("internal")?.status).toBe("needs-auth"));

    expect((registry.getServer("internal")?.config as { oauth?: unknown }).oauth).toBeUndefined();
    expect(tools.get("mcp__internal__authenticate")).toBeFalsy();
    expect(authDetails[0].oauth).toBe(false);
    await registry.dispose();
  });

  it("显式 oauth 配置在 401 后仍挂占位（不依赖 challenge）", async () => {
    const { registry, tools } = await makeRegistry(
      { gh: httpServer("gh", { clientId: "test-client" }) },
      { unauthorized: true },
    );
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("needs-auth"));
    expect(tools.get("mcp__gh__authenticate")).toBeTruthy();
    await registry.dispose();
  });

  it("refreshFailed 只重连 failed server，跳过 connected/needs-auth", async () => {
    // 三个 server 首轮：flaky 失败、ok 连上、auth 卡 needs-auth。
    // 自定义工厂按 server id 给不同 setup（makeRegistry 的工厂能拿到 server config）。
    const cwd = await makeCwd();
    const workspace = createWorkspace(cwd);
    const tools = new ToolRegistry();
    let attempt = 0;
    const registry = new McpRegistry(
      workspace,
      { ...DEFAULT_MCP_RUNTIME },
      {
        flaky: stdioServer("flaky"),
        ok: stdioServer("ok"),
        auth: httpServer("auth"),
      },
      (server) => {
        if (server.id === "flaky") {
          // 第一次连接失败，第二次（refresh）成功。
          attempt++;
          return new FakeTransport(attempt === 1 ? { failConnect: true } : { tools: [] });
        }
        if (server.id === "ok") return new FakeTransport({ tools: [] });
        // auth：401 无 challenge → needs-auth（非 oauth）。
        return new FakeTransport({ unauthorized: true });
      },
    );
    registry.attach(tools);

    await registry.start();
    await vi.waitFor(() => {
      expect(registry.getServer("flaky")?.status).toBe("failed");
      expect(registry.getServer("ok")?.status).toBe("connected");
      expect(registry.getServer("auth")?.status).toBe("needs-auth");
    });

    const retried = registry.refreshFailed();
    expect(retried).toEqual(["flaky"]); // 只有 failed 的被重连
    await vi.waitFor(() => expect(registry.getServer("flaky")?.status).toBe("connected"));
    // ok / auth 没被打扰。
    expect(registry.getServer("ok")?.status).toBe("connected");
    expect(registry.getServer("auth")?.status).toBe("needs-auth");
    await registry.dispose();
  });

  // ── v1.0 常驻化：attach/detach、多附件投影、reload diff、fan-out ──────

  it("无附件时也能连接并缓存工具；后 attach 的 ToolRegistry 立即拿到已连工具（不重新握手）", async () => {
    const cwd = await makeCwd();
    const workspace = createWorkspace(cwd);
    let startCount = 0;
    const registry = new McpRegistry(
      workspace,
      { ...DEFAULT_MCP_RUNTIME },
      { gh: stdioServer("gh") },
      () => {
        startCount++;
        return new FakeTransport({ tools: SIMPLE_TOOLS });
      },
    );
    // 关键：start 前不 attach——模拟"扩展激活即连接，但 runtime 尚未创建"。
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));
    expect(startCount).toBe(1); // 已握手完成

    // 之后才来一个 runtime，attach 自己的 ToolRegistry：应从缓存重放，不再 spawn/握手。
    const laterTools = new ToolRegistry();
    registry.attach(laterTools);
    expect(startCount).toBe(1); // 没有第二次握手
    expect(laterTools.get("mcp__gh__ping")).toBeTruthy();
    expect(laterTools.get("mcp__gh__search_issues")).toBeTruthy();
    await registry.dispose();
  });

  it("detach 清空该附件的 mcp__ 工具但不影响服务连接和其他附件", async () => {
    const cwd = await makeCwd();
    const workspace = createWorkspace(cwd);
    const registry = new McpRegistry(
      workspace,
      { ...DEFAULT_MCP_RUNTIME },
      { gh: stdioServer("gh") },
      () => new FakeTransport({ tools: SIMPLE_TOOLS }),
    );
    const toolsA = new ToolRegistry();
    const toolsB = new ToolRegistry();
    const attA = registry.attach(toolsA);
    const attB = registry.attach(toolsB);
    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));
    expect(toolsA.get("mcp__gh__ping")).toBeTruthy();
    expect(toolsB.get("mcp__gh__ping")).toBeTruthy();

    // 一个 runtime 关闭（detach）：它自己的投影清空，服务仍 connected，另一个附件不受影响。
    attA.detach();
    expect(toolsA.get("mcp__gh__ping")).toBeUndefined();
    expect(toolsA.get("tool_search")).toBeUndefined(); // 元工具也一并清掉
    expect(registry.getServer("gh")?.status).toBe("connected");
    expect(toolsB.get("mcp__gh__ping")).toBeTruthy();

    attB.detach();
    await registry.dispose();
  });

  it("reloadServers 按 id diff：added 连、removed 断、unchanged 不重连、changed 重连", async () => {
    const cwd = await makeCwd();
    const workspace = createWorkspace(cwd);
    const created: FakeTransport[] = [];
    const registry = new McpRegistry(
      workspace,
      { ...DEFAULT_MCP_RUNTIME },
      { keep: stdioServer("keep"), gone: stdioServer("gone") },
      () => {
        const t = new FakeTransport({ tools: SIMPLE_TOOLS });
        created.push(t);
        return t;
      },
    );
    registry.attach(new ToolRegistry());
    await registry.start();
    await vi.waitFor(() => {
      expect(registry.getServer("keep")?.status).toBe("connected");
      expect(registry.getServer("gone")?.status).toBe("connected");
    });
    const keepTransport = created.find((_, i) => i === 0)!;
    const initialCount = created.length;

    // reload：删掉 gone、新增 added、保留 keep 不变。
    await registry.reloadServers({
      keep: stdioServer("keep"),
      added: stdioServer("added"),
    });

    // gone 断开且 handle 消失。
    await vi.waitFor(() => expect(registry.getServer("gone")).toBeUndefined());
    // added 自动连上。
    await vi.waitFor(() => expect(registry.getServer("added")?.status).toBe("connected"));
    // keep 的 transport 没被换（unchanged 不重连）——旧 transport 没 close，也没新建。
    expect(keepTransport.closed).toBe(false);
    // 只新增了 added 一个 transport（gone 的关闭不算新建）。
    expect(created.length).toBe(initialCount + 1);

    // changed：改 env（解析后配置不同）→ 重连，旧 transport 被 close。
    await registry.reloadServers({
      keep: stdioServer("keep", { env: { FOO: "1" } } as never),
      added: stdioServer("added"),
    });
    await vi.waitFor(() => expect(keepTransport.closed).toBe(true));
    await vi.waitFor(() => expect(registry.getServer("keep")?.status).toBe("connected"));

    await registry.dispose();
  });

  it("onServerStatus fan-out 到所有附件与全局监听者", async () => {
    const cwd = await makeCwd();
    const workspace = createWorkspace(cwd);
    const registry = new McpRegistry(
      workspace,
      { ...DEFAULT_MCP_RUNTIME },
      { gh: stdioServer("gh") },
      () => new FakeTransport({ tools: SIMPLE_TOOLS }),
    );
    const aStatuses: string[] = [];
    const bStatuses: string[] = [];
    const globalStatuses: string[] = [];
    const attA = registry.attach(new ToolRegistry());
    attA.setListeners({ onServerStatus: (h) => aStatuses.push(h.status) });
    const attB = registry.attach(new ToolRegistry());
    attB.setListeners({ onServerStatus: (h) => bStatuses.push(h.status) });
    registry.setGlobalListeners({ onServerStatus: (h) => globalStatuses.push(h.status) });

    await registry.start();
    await vi.waitFor(() => expect(registry.getServer("gh")?.status).toBe("connected"));

    expect(aStatuses).toContain("connected");
    expect(bStatuses).toContain("connected");
    expect(globalStatuses).toContain("connected");
    await registry.dispose();
  });

  it("refreshAll 重连已连接 server（关闭旧 transport、重新握手），failed 也重连，needs-auth 跳过", async () => {
    const cwd = await makeCwd();
    const workspace = createWorkspace(cwd);
    const created: FakeTransport[] = [];
    let okAttempt = 0;
    const registry = new McpRegistry(
      workspace,
      { ...DEFAULT_MCP_RUNTIME },
      {
        ok: stdioServer("ok"),
        flaky: stdioServer("flaky"),
        auth: httpServer("auth"),
      },
      (server) => {
        if (server.id === "ok") {
          okAttempt++;
          const t = new FakeTransport({ tools: SIMPLE_TOOLS });
          created.push(t);
          return t;
        }
        if (server.id === "flaky") {
          return new FakeTransport({ failConnect: true });
        }
        return new FakeTransport({ unauthorized: true });
      },
    );
    registry.attach(new ToolRegistry());
    await registry.start();
    await vi.waitFor(() => {
      expect(registry.getServer("ok")?.status).toBe("connected");
      expect(registry.getServer("flaky")?.status).toBe("failed");
      expect(registry.getServer("auth")?.status).toBe("needs-auth");
    });
    const firstOk = created.find((_, i) => i === 0)!;
    expect(firstOk.closed).toBe(false);

    const retried = registry.refreshAll();
    // ok（connected）和 flaky（failed）都被重连；auth（needs-auth）不碰。
    expect(retried.sort()).toEqual(["flaky", "ok"]);

    // 旧的 ok transport 被关掉，新的建起来。
    await vi.waitFor(() => expect(firstOk.closed).toBe(true));
    await vi.waitFor(() => expect(registry.getServer("ok")?.status).toBe("connected"));
    expect(okAttempt).toBe(2);
    await registry.dispose();
  });
});
