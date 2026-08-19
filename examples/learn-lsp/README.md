# learn-lsp：最小 LSP client 教学 demo

这个目录配合 [`docs/stages/v1.1-lsp-primer.md`](../../docs/stages/v1.1-lsp-primer.md) 第 12 节使用。

目的：让你**亲手摸到 LSP 协议长什么样**——不依赖 `vscode-jsonrpc`，自己拼 `Content-Length` 头、自己发 `initialize`、自己收 `publishDiagnostics`，每条消息都打到终端。

## 文件

- `minimal-client.mjs` —— ~180 行零依赖 Node 脚本
- `sample.ts` —— TypeScript 测试文件（配合 typescript-language-server）
- `sample.go` —— Go 测试文件（配合 gopls）

## 跑一遍

### 1. 装一个 LSP server

选一个你机器上方便的：

```bash
# TypeScript（需要 Node/npm）
npm i -g typescript-language-server typescript

# 或 Go（需要 Go 工具链）
go install golang.org/x/tools/gopls@latest
```

### 2. 跑 demo

TypeScript：

```bash
cd examples/learn-lsp
node minimal-client.mjs \
  --server typescript-language-server --args "--stdio" \
  --file ./sample.ts --line 5 --character 10
```

Go（需要先 `go mod init demo`）：

```bash
cd examples/learn-lsp
go mod init demo
node minimal-client.mjs \
  --server gopls \
  --file ./sample.go --line 7 --character 6
```

### 3. 你会看到什么

终端按时间顺序打印每一条 JSON-RPC 消息：

```
▶ Spawning: typescript-language-server --stdio

→ initialize  (247 bytes)
  {"jsonrpc":"2.0","id":1,"method":"initialize","params":{...}}

← notification: window/logMessage
  {"jsonrpc":"2.0","method":"window/logMessage","params":{...}}

← response #1
  {"jsonrpc":"2.0","id":1,"result":{"capabilities":{...},"serverInfo":{...}}}

✓ Server: typescript-language-server 1.2.3

→ initialized  (42 bytes)
→ textDocument/didOpen  (...)

← notification: textDocument/publishDiagnostics
  {"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{...}}

→ textDocument/hover  (...)
← response #4

════════════════════════════════════════
📖 HOVER RESULT:
════════════════════════════════════════
```

## 建议的学习顺序

1. **先直接跑一遍**，观察消息流顺序——这就是 primer §4 讲的生命周期。
2. **读 `minimal-client.mjs`**，重点看三段：
   - `send()` 里 `Content-Length` 头是怎么拼的；
   - `child.stdout.on("data")` 里的 buffer 状态机怎么分帧；
   - `main()` 里 `initialize → initialized → didOpen → hover → shutdown/exit` 这个顺序。
3. **改脚本试别的方法**：
   - 把 hover 换成 `textDocument/definition`，改 method 名和 params 即可；
   - 加一个 `textDocument/references`，看返回的 Location 数组；
   - 加一个 `textDocument/documentSymbol`，看文件结构树。
4. **把 `setTimeout(1500)` 改小改大**，观察 server 还没分析完时 hover 返回什么（这就是 primer 第 9 节说的"诊断是异步的"）。
5. **删掉 `child.stderr.resume()` 那一行**（本 demo 里是 `child.stderr.on("data", ...)`）——某些 server 在大量日志输出时会因此挂起，这就是 primer 第 9 节的坑 #3。

## 这个 demo 故意没做的事

- 没有增量文本同步（只 didOpen 一次，didChange 不发）；
- 没有 server 崩溃重启；
- 没有请求超时；
- 没有 capability 协商（假设 server 支持 hover，直接发）；
- 没有多 server 路由；
- 没有处理 `workspace/configuration` 的真实取值（一律返回 null）；
- 没有 pull diagnostics。

这些都是 v1.1 真正实现时要补的——见 primer §8 的三期拆解。

## 常见问题

**`spawn typescript-language-server ENOENT`**：server 不在 PATH。确认 `npm i -g` 装成功了，`npm bin -g` 的路径在 PATH 里。

**hover 返回 `null`**：
- 行列没落在一个符号上（1-based，自己数一遍）；
- server 还没分析完（把 1500ms 的 sleep 调大）；
- 文件有语法错误，server 拒绝分析（看 stderr 输出）。

**gopls 报 "no go.mod file"**：在 `examples/learn-lsp/` 下跑 `go mod init demo`。

**想看更多底层细节**：把脚本里 `console.log` 都打开，或者用 `socat`/`nc` 把 server 的 stdio 桥到 TCP 用 Wireshark 抓——但通常没必要，本脚本的打印已经足够。
