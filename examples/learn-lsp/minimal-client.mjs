#!/usr/bin/env node
/**
 * 零依赖的最小 LSP client —— 教学演示
 *
 * 作用：spawn 一个 language server，走完 initialize 握手，打开一个文件，
 * 发一次 hover 请求，把所有来往的 JSON-RPC 消息漂亮地打到终端。
 *
 * 不依赖 vscode-jsonrpc，自己实现 Content-Length 分帧——让你看见协议长什么样。
 *
 * 用法：
 *   1. 先装一个 LSP server，比如：
 *        npm i -g typescript-language-server typescript
 *      或
 *        go install golang.org/x/tools/gopls@latest
 *
 *   2. 跑：
 *        node minimal-client.mjs --server typescript-language-server --args "--stdio" \
 *             --file ./sample.ts --line 1 --character 8
 *
 *      或 Go：
 *        node minimal-client.mjs --server gopls \
 *             --file ./sample.go --line 3 --character 6
 *
 *   --line / --character 是 1-based（和编辑器 UI 一致），脚本内部会转成 0-based。
 */

import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

// ---------- 1. 解析命令行参数 ----------

function parseArgs(argv) {
  const opts = { args: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--server") opts.server = argv[++i]
    else if (a === "--args") opts.args.push(...argv[++i].split(/\s+/))
    else if (a === "--file") opts.file = argv[++i]
    else if (a === "--line") opts.line = Number(argv[++i])
    else if (a === "--character") opts.character = Number(argv[++i])
  }
  if (!opts.server || !opts.file) {
    console.error("Usage: minimal-client.mjs --server <bin> [--args '...'] --file <path> [--line N] [--character N]")
    process.exit(1)
  }
  opts.line ??= 1
  opts.character ??= 1
  return opts
}

const opts = parseArgs(process.argv.slice(2))

// ---------- 2. 启动 language server 子进程 ----------

console.log(`\n▶ Spawning: ${opts.server} ${opts.args.join(" ")}`)
const child = spawn(opts.server, opts.args, {
  cwd: process.cwd(),
  stdio: ["pipe", "pipe", "pipe"],
})

// stderr 不参与协议，但必须消费——否则 server 写满管道会卡死
child.stderr.on("data", (d) => process.stderr.write(`  [server stderr] ${d}`))
child.on("error", (err) => {
  console.error(`\n✗ Failed to spawn server: ${err.message}`)
  console.error("  （检查 server 名字是否拼对、是否在 PATH 里）")
  process.exit(1)
})
child.on("exit", (code) => console.log(`\n▶ Server exited with code ${code}`))

// ---------- 3. JSON-RPC 分帧（协议层最小实现）----------

// LSP over stdio 的每条消息长这样：
//   Content-Length: 152\r\n
//   \r\n
//   {"jsonrpc":"2.0","id":1,...}
//
// 我们用一个简单的 buffer 状态机：先找 \r\n\r\n 拿到 header，解析出
// Content-Length，再读恰好那么多字节的 body。

let recvBuf = Buffer.alloc(0)
const pending = new Map() // id -> { resolve, method }
let nextId = 1

function send(message) {
  const body = JSON.stringify(message)
  const framed = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`
  console.log(`\n→ ${message.method ?? `response #${message.id}`}  (${body.length} bytes)`)
  console.log(`  ${body}`)
  child.stdin.write(framed)
}

function request(method, params) {
  const id = nextId++
  send({ jsonrpc: "2.0", id, method, params })
  return new Promise((resolve) => pending.set(id, { resolve, method }))
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params })
}

child.stdout.on("data", (chunk) => {
  recvBuf = Buffer.concat([recvBuf, chunk])

  // 循环：一个 chunk 里可能有好几条消息
  while (true) {
    const headerEnd = recvBuf.indexOf("\r\n\r\n")
    if (headerEnd === -1) return // header 还没收全

    const header = recvBuf.subarray(0, headerEnd).toString("utf8")
    const match = /Content-Length: (\d+)/i.exec(header)
    if (!match) {
      console.error("✗ No Content-Length header, dropping buffer")
      recvBuf = Buffer.alloc(0)
      return
    }
    const length = Number(match[1])
    const bodyStart = headerEnd + 4
    if (recvBuf.length < bodyStart + length) return // body 还没收全

    const body = recvBuf.subarray(bodyStart, bodyStart + length).toString("utf8")
    recvBuf = recvBuf.subarray(bodyStart + length)

    handleMessage(body)
  }
})

function handleMessage(body) {
  let msg
  try {
    msg = JSON.parse(body)
  } catch (e) {
    console.error("✗ Malformed JSON from server:", body)
    return
  }

  // 三种情况：response（有 id 且有 result/error）、server→client request、notification
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    console.log(`\n← response #${msg.id}${msg.error ? " (ERROR)" : ""}`)
    console.log(`  ${body}`)
    const waiter = pending.get(msg.id)
    if (waiter) {
      pending.delete(msg.id)
      waiter.resolve(msg)
    }
    return
  }

  if (msg.id !== undefined && msg.method) {
    // server → client request。演示里我们一律回 null，真实 client 要按 method 处理。
    console.log(`\n← server request: ${msg.method} (id=${msg.id})`)
    console.log(`  ${body}`)
    send({ jsonrpc: "2.0", id: msg.id, result: null })
    return
  }

  // notification（没有 id）
  console.log(`\n← notification: ${msg.method}`)
  console.log(`  ${body}`)
  // 对于 window/logMessage、textDocument/publishDiagnostics 等，什么都不用回
}

// ---------- 4. 走一遍完整流程 ----------

async function main() {
  const filePath = path.resolve(opts.file)
  const fileUrl = pathToFileURL(filePath).href
  const text = await readFile(filePath, "utf8")

  // 简单按扩展名猜 language id——真正的客户端有一张完整映射表
  const langByExt = {
    ".ts": "typescript", ".tsx": "typescriptreact",
    ".js": "javascript", ".jsx": "javascriptreact",
    ".go": "go", ".rs": "rust", ".py": "python", ".rb": "ruby",
    ".java": "java", ".c": "c", ".cpp": "cpp", ".h": "c",
    ".lua": "lua", ".zig": "zig",
  }
  const languageId = langByExt[path.extname(filePath)] ?? "plaintext"

  // 4.1 initialize 握手
  const init = await request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(process.cwd() + "/").href,
    capabilities: {
      textDocument: {
        synchronization: { didSave: true, didOpen: true, didChange: true },
      },
      workspace: { configuration: true },
    },
  })
  if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`)
  console.log(`\n✓ Server: ${init.result.serverInfo?.name ?? "unknown"} ${init.result.serverInfo?.version ?? ""}`)

  notify("initialized", {})

  // 4.2 告诉 server 我们"打开"了一个文件——必须先 didOpen，之后才能 hover/definition
  notify("textDocument/didOpen", {
    textDocument: {
      uri: fileUrl,
      languageId,
      version: 0,
      text,
    },
  })

  // 4.3 给 server 一点时间做初始分析（生产代码不会这么粗暴 sleep）
  await new Promise((r) => setTimeout(r, 1500))

  // 4.4 发一个 hover 请求。LSP position 是 0-based，所以 -1
  const hover = await request("textDocument/hover", {
    textDocument: { uri: fileUrl },
    position: { line: opts.line - 1, character: opts.character - 1 },
  })

  console.log("\n════════════════════════════════════════")
  console.log("📖 HOVER RESULT (human-friendly view):")
  console.log("════════════════════════════════════════")
  const contents = hover.result?.contents
  if (!contents) {
    console.log("(no hover —— 该位置没有符号信息，或 server 还没分析完)")
  } else if (typeof contents === "string") {
    console.log(contents)
  } else if (Array.isArray(contents)) {
    for (const block of contents) console.log(block.value ?? JSON.stringify(block))
  } else {
    console.log(contents.value ?? JSON.stringify(contents, null, 2))
  }

  // 4.5 优雅关闭
  await request("shutdown", {})
  notify("exit", {})
  child.stdin.end()
}

main().catch((e) => {
  console.error(e)
  child.kill()
  process.exit(1)
})
