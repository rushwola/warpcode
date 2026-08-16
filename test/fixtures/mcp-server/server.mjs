#!/usr/bin/env node
/**
 * 假 stdio MCP server（测试夹具）。
 *
 * 用纯 Node（无依赖、无编译）实现最小 JSON-RPC over newline-delimited stdio，
 * 供 StdioTransport / McpClient 集成测试连接全链路：
 *   - initialize / notifications/initialized 握手
 *   - tools/list（回显配置的工具）
 *   - tools/call（echo 工具回显输入；crash 工具直接退出进程）
 *   - 支持收到 notifications/cancelled 时取消进行中的慢工具
 *
 * 行为可通过命令行参数/环境变量裁剪：
 *   --tools <n>      生成 n 个名为 tool_0..tool_n-1 的工具
 *   --instructions   initialize 返回的 instructions 文本
 *   --fail-init      initialize 返回错误
 *   stderr 输出走诊断（测试可断言不进模型上下文）
 */
import readline from "node:readline";

const args = process.argv.slice(2);
const toolCountArg = args.indexOf("--tools");
const toolCount = toolCountArg >= 0 ? parseInt(args[toolCountArg + 1], 10) : 2;
const instructionsIdx = args.indexOf("--instructions");
const instructions = instructionsIdx >= 0 ? args[instructionsIdx + 1] : undefined;
const failInit = args.includes("--fail-init");

function makeTools() {
  const tools = [
    {
      name: "echo",
      description: "Echoes back the input text (fixture).",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
  ];
  for (let i = 0; i < Math.max(0, toolCount - 1); i++) {
    tools.push({
      name: `tool_${i}`,
      description: `Fixture tool number ${i}`,
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
    });
  }
  return tools;
}

const TOOLS = makeTools();
const pendingCancelled = new Set();

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function logStderr(msg) {
  process.stderr.write(`[fixture] ${msg}\n`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  handle(msg);
});

function handle(msg) {
  // 通知（无 id）
  if (msg.method && msg.id === undefined) {
    if (msg.method === "notifications/cancelled") {
      const reqId = msg.params?.requestId;
      if (reqId !== undefined) pendingCancelled.add(String(reqId));
    }
    return;
  }

  if (msg.method === "initialize") {
    if (failInit) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "init forced to fail" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "fixture-mcp-server", version: "0.0.1" },
        ...(instructions ? { instructions } : {}),
      },
    });
    return;
  }

  if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
    return;
  }

  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (name === "crash") {
      logStderr("crash tool invoked, exiting");
      process.exit(1);
    }
    if (pendingCancelled.has(String(msg.id))) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32800, message: "cancelled" } });
      pendingCancelled.delete(String(msg.id));
      return;
    }
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown tool ${name}` } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: `fixture:${name}:${JSON.stringify(msg.params?.arguments ?? {})}` }],
        isError: false,
      },
    });
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
  }
}

logStderr("fixture server started");
