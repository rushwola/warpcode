#!/usr/bin/env node
/**
 * 假 stdio LSP server（测试夹具，PR-1）。
 *
 * 用 vscode-jsonrpc 的消息分帧（Content-Length 头，非 MCP 的换行 JSON）实现一个最小
 * 但协议正确的 LSP server，供 LspClient 集成测试连接全链路：
 *   - initialize 握手（声明 hoverProvider）+ initialized 通知
 *   - textDocument/didOpen/didChange 跟踪打开的文档
 *   - textDocument/hover：在已打开文档里返回包含该行内容的 markdown
 *   - 应答 window/workDoneProgress/create（避免 client 挂起）
 *
 * 行为裁剪（命令行参数）：
 *   --stall-init     收到 initialize 后不回复（测试 client 45s 超时，测试里用短超时不真等）
 *   --crash-after-init  initialize 后立即 exit(1)（测试崩溃上报）
 *   --workdone       initialize 后主动发 window/workDoneProgress/create 反向请求
 *
 * 该文件不参与编译，纯 Node ESM。
 */
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";

const args = process.argv.slice(2);
const stallInit = args.includes("--stall-init");
const crashAfterInit = args.includes("--crash-after-init");
const sendWorkDone = args.includes("--workdone");
// 诊断模式（PR-4 测试双通道）：
//   --push-diag  didOpen/didChange 后主动 publishDiagnostics
//   --pull-diag  声明 diagnosticProvider，响应 textDocument/diagnostic
//   --pull-delay-ms <n>  pull 响应延迟 n 毫秒（测慢通道不阻塞）
const pushDiag = args.includes("--push-diag");
const pullDiag = args.includes("--pull-diag");
const pullDelayMs = Number(args[args.indexOf("--pull-delay-ms") + 1] ?? 0) || 0;

const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);

const docs = new Map();

connection.onRequest("initialize", (params) => {
  if (sendWorkDone) {
    // 反向请求：client 必须应答 null，否则这个请求会一直 pending。
    connection.sendRequest("window/workDoneProgress/create", { token: "test-token" })
      .catch(() => {});
  }
  if (stallInit) {
    // 永不回复，让 client 超时。
    return new Promise(() => {});
  }
  const capabilities = {
    textDocumentSync: { openClose: true, change: 1 },
    hoverProvider: true,
    documentSymbolProvider: true,
    workspaceSymbolProvider: true,
  };
  if (pullDiag) {
    // 声明支持 pull diagnostics（静态 diagnosticProvider）。
    capabilities.diagnosticProvider = { interFileDependencies: false, workspaceDiagnostics: false };
  }
  return {
    capabilities,
    serverInfo: { name: "fixture-lsp-server", version: "0.0.0" },
  };
});

connection.onNotification("initialized", () => {
  // 等握手真正完成（client 已读到 initialize 响应）再崩溃，模拟运行中崩溃。
  if (crashAfterInit) setImmediate(() => process.exit(1));
});

/** 根据文本构造一条假诊断：含 "ERROR" 字样的行报 error。 */
function diagnosticsFor(uri, text, version) {
  const lines = text.split("\n");
  const items = [];
  lines.forEach((line, i) => {
    const col = line.indexOf("ERROR");
    if (col >= 0) {
      items.push({
        range: { start: { line: i, character: col }, end: { line: i, character: col + 5 } },
        message: `unexpected token: ${line.slice(col, col + 12).trim()}`,
        severity: 1,
        source: "fixture",
      });
    }
  });
  return { uri, version, diagnostics: items };
}

function pushIfEnabled(uri, text, version) {
  if (!pushDiag) return;
  // 异步推，模拟真实 server 在分析后才 publish。
  setImmediate(() => {
    connection.sendNotification("textDocument/publishDiagnostics", diagnosticsFor(uri, text, version));
  });
}

connection.onNotification("textDocument/didOpen", (params) => {
  docs.set(params.textDocument.uri, params.textDocument.text);
  pushIfEnabled(params.textDocument.uri, params.textDocument.text, 0);
});
connection.onNotification("textDocument/didChange", (params) => {
  const uri = params.textDocument.uri;
  const text = params.contentChanges?.[0]?.text ?? "";
  const version = params.textDocument.version ?? 0;
  docs.set(uri, text);
  pushIfEnabled(uri, text, version);
});

// pull 通道：textDocument/diagnostic 返回报告（可配置延迟测慢通道）。
connection.onRequest("textDocument/diagnostic", (params) => {
  const uri = params.textDocument.uri;
  const text = docs.get(uri) ?? "";
  const report = { kind: "full", items: diagnosticsFor(uri, text, 0).diagnostics };
  if (pullDelayMs > 0) {
    return new Promise((resolve) => setTimeout(() => resolve(report), pullDelayMs));
  }
  return report;
});

connection.onRequest("shutdown", () => null);
connection.onNotification("exit", () => process.exit(0));

connection.onRequest("textDocument/hover", (params) => {
  const text = docs.get(params.textDocument.uri) ?? "";
  const line = text.split("\n")[params.position.line] ?? "";
  return {
    contents: { kind: "markdown", value: `**hover**: ${line.trim()}` },
  };
});

// documentSymbol：按协议默认返回扁平 SymbolInformation（位置包在 .location 里），
// 刻意不用层级 DocumentSymbol 形状--client 的归一化必须两种形状都能吃。
connection.onRequest("textDocument/documentSymbol", (params) => {
  const uri = params.textDocument.uri;
  const text = docs.get(uri) ?? "";
  const symbols = [];
  text.split("\n").forEach((line, i) => {
    const m = /^export function (\w+)/.exec(line) || /^(\w+) = /m.exec(line);
    if (m) {
      symbols.push({
        name: m[1],
        kind: 12, // Function
        location: { uri, range: { start: { line: i, character: 0 }, end: { line: i, character: line.length } } },
      });
    }
  });
  return symbols;
});

// workspace/symbol：只在已打开文档的符号里做前缀匹配（够测归一化即可）。
connection.onRequest("workspace/symbol", (params) => {
  const results = [];
  for (const [uri, text] of docs) {
    text.split("\n").forEach((line, i) => {
      const m = /^export function (\w+)/.exec(line);
      if (m && m[1].toLowerCase().startsWith(params.query.toLowerCase())) {
        results.push({
          name: m[1],
          kind: 12,
          location: { uri, range: { start: { line: i, character: 0 }, end: { line: i, character: m[1].length } } },
        });
      }
    });
  }
  return results;
});

connection.listen();
