/**
 * web server 测试支架（β2 M2a）。
 *
 * 把"临时工作区 + 假 llm 的真七件套 runtime + loopback server（--port 0）"
 * 的标准启动序列收口在一处，与 test/v2/support 的 runtime-harness 同款纪律：
 * 内核、观测插件、工具脉全部走生产代码，只有 llm 脏腑经同名属主替换接脚本。
 *
 * 句柄清理是本支架最重要的职责：vitest 未开 forceExit，任何存活 socket/插件
 * 都会让整组测试进程悬挂。cleanup 严格按 WS → HTTP server → runtime → 临时目录
 * 逆序回收，测试只需在 finally 里调一次。
 */
import type { ServiceFactory } from "../../../../src/v2/kernel/index.js";
import type { LlmMessage, LlmUsage } from "../../../../src/llm/provider.js";
import type { LlmZang } from "../../../../src/v2/plugins/core-zang/llm.js";
import type { V2Runtime } from "../../../../src/v2/runtime/index.js";
import { createV2Runtime } from "../../../../src/v2/runtime/index.js";
import { createWebServer, type WebServerHandle } from "../../../../src/entrypoints/web/server/index.js";
import { makeFakeBuiltins, waitFor } from "../../../v2/support/runtime-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../../../v2/support/tmp-workspace.js";
import { createFakeLlm, textScript } from "../../../v2/support/fake-llm.js";

const DEFAULT_USAGE: LlmUsage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** 最小纯文本假 llm 工厂：server 测试只关心事件流，不关心工具轨。 */
export function textLlmFactory(text = "ok"): ServiceFactory<LlmZang> {
  const message: LlmMessage = {
    id: "msg-web-text",
    role: "assistant",
    content: [{ type: "text", text }],
  };
  const fake = createFakeLlm(textScript({ textChunks: [text], message, usage: DEFAULT_USAGE }));
  return () => fake.zang;
}

export interface StartWebHarnessOptions {
  /** 自定义装配清单（如六插件无观测件人体）；缺省走默认七件套。 */
  manifest?: unknown;
  /** observability namespace 配置，落盘到 warpcode.jsonc。 */
  observabilityConfig?: unknown;
  /** 替换默认纯文本假 llm（需要 GATE 门闸等场景）。 */
  llmFactory?: ServiceFactory<LlmZang>;
  /** 工作区路径前缀（仍走 mkdtemp，仅前缀可定制）。 */
  prefix?: string;
  /** v2.1-L1：注入临时人体库根，避免测试触碰真实 ~/.warpcode/bodies。 */
  bodiesRoot?: string;
}

export interface WebHarness {
  tmp: TmpWorkspace;
  runtime: V2Runtime;
  server: WebServerHandle;
  /** 实际监听端口（系统分配）。 */
  port: number;
  /** 形如 http://127.0.0.1:<port> 的根地址。 */
  baseUrl: string;
  /** 一次性逆序回收；重复调用安全。 */
  cleanup(): Promise<void>;
}

/** 启动真 runtime + 真 server 的完整人体；监听 127.0.0.1 临时端口。 */
export async function startWebHarness(
  options: StartWebHarnessOptions = {},
): Promise<WebHarness> {
  const tmp = makeTmpWorkspace(options.prefix ?? "warpcode-web-");
  if (options.observabilityConfig !== undefined) {
    tmp.write(
      ".warpcode/warpcode.jsonc",
      JSON.stringify({ observability: options.observabilityConfig }),
    );
  }
  const assemblyPath = options.manifest
    ? tmp.write(".warpcode/assembly.jsonc", JSON.stringify(options.manifest, null, 2))
    : undefined;

  const runtime = await createV2Runtime({
    root: tmp.dir,
    ...(assemblyPath ? { assemblyPath } : {}),
    ...(options.bodiesRoot ? { bodiesRoot: options.bodiesRoot } : {}),
    builtins: makeFakeBuiltins({
      root: tmp.dir,
      llmFactory: options.llmFactory ?? textLlmFactory(),
    }),
  });
  const server = await createWebServer({
    runtime,
    port: 0,
    workspace: tmp.dir,
  });

  let cleaned = false;
  return {
    tmp,
    runtime,
    server,
    port: server.port,
    baseUrl: server.url,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      // 先掐 HTTP/WS（含 keep-alive），再逆序卸载插件，最后删临时目录。
      await server.close().catch(() => {});
      await runtime.dispose().catch(() => {});
      tmp.cleanup();
    },
  };
}

/** 导线帧形状（业务帧 + seq:0 控制帧的并集，测试侧只做结构断言）。 */
export interface WireFrame {
  seq: number;
  event: string;
  payload: unknown;
}

export interface SocketCollector {
  /** 已收到的全部帧（含 _hello/_gap 控制帧），按到达顺序。 */
  frames: WireFrame[];
  /** 等待谓词命中（默认 2s 超时），避免固定 sleep。 */
  waitUntil(
    predicate: (frames: WireFrame[]) => boolean,
    opts?: { label?: string },
  ): Promise<void>;
  /** 关闭连接。 */
  close(): void;
}

/**
 * 打开一条全局 WebSocket（Node 22+ undici 实现）并收集 JSON 文本帧。
 * 不用 ws 包的客户端：生产浏览器只有全局 WebSocket，测试尽量贴着真实形态。
 * resolve 时机选在首帧（协议保证是 _hello）到达后——open 事件先于消息投递，
 * 立即读 frames 会拿到空数组。
 */
export function openCollector(url: string): Promise<SocketCollector> {
  const ws = new WebSocket(url);
  const frames: WireFrame[] = [];
  const collector: SocketCollector = {
    frames,
    waitUntil: (predicate, opts) =>
      waitFor(() => predicate(frames), { label: opts?.label ?? "等待 WS 帧谓词成立" }),
    close: () => ws.close(),
  };
  return new Promise((resolve, reject) => {
    ws.addEventListener("message", (event) => {
      frames.push(JSON.parse(String(event.data)) as WireFrame);
      // 首帧即 _hello：连接确立的语义以协议帧为准，而非传输层 open。
      if (frames.length === 1) resolve(collector);
    });
    ws.addEventListener("error", (event) => {
      // open 之前失败：拒绝 Promise；open 之后的失败由各测试自己监听 close。
      if (frames.length === 0) reject(event);
    });
  });
}

/** 便捷 POST：把指令 JSON 打到 /api/commands，返回原始 Response 供状态码断言。 */
export function postCommand(
  baseUrl: string,
  body: unknown,
  init: { headers?: Record<string, string> } = {},
): Promise<Response> {
  return fetch(`${baseUrl}/api/commands`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...init.headers },
    body: JSON.stringify(body),
  });
}
