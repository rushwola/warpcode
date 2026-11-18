/**
 * 双载体符合性测试共享支架（β2 M2b，spec §7）。
 *
 * 本文件收口三类东西：
 * 1. 从 α3 tool-meridian/runtime-e2e 复制的最小替身工厂（假 llm 脚本队列、记录型
 *    假 shell、同名属主壳、DIY echo fixture）——旧 e2e 一行不动，conformance 自带副本；
 * 2. 载体中立的运行环境：Trace（经 carrier.on 的事件留痕）、ScenarioClient（经载体的
 *    debugQuery 封装，requestId 每次运行从 1 重新编号，保证双载体轨迹可逐字段比对）；
 * 3. 两种载体的装配函数与归一化比对工具（墙钟白名单 + 单调性纪律）。
 *
 * 红线：场景代码只经 Carrier 交互（send/on），不直读内核；替身句柄（shell.calls、
 * llmRequests、permission.calls、文件系统效果）是内核侧观察，不违载体中立——
 * 两个载体跑的是同一套生产内核，替身本来就长在内核里。
 */
import type {
  LlmMessage,
  LlmStreamEvent,
  LlmToolCallContent,
  LlmUsage,
} from "../../../../src/llm/provider.js";
import type {
  Kernel,
  Plugin,
  ServiceFactory,
} from "../../../../src/v2/kernel/index.js";
import type { LlmZang } from "../../../../src/v2/plugins/core-zang/llm.js";
import type {
  ShellExecOptions,
  ShellExecResult,
  ShellZang,
} from "../../../../src/v2/plugins/core-zang/shell.js";
import type {
  Carrier,
  ProjectionEvents,
  V2Runtime,
} from "../../../../src/v2/runtime/index.js";
import {
  createV2Runtime,
  PROJECTION_EVENT_NAMES,
} from "../../../../src/v2/runtime/index.js";
import type {
  PermissionPrompt,
  PermissionRequester,
} from "../../../../src/v2/plugins/loader/trust.js";
import type { ProjectionBus } from "../../../../src/v2/contract/events.js";
import { createWebServer } from "../../../../src/entrypoints/web/server/index.js";
import { HttpWsCarrier } from "../../../../src/entrypoints/web/client/lib/carrier-http-ws.js";
import {
  makeFakeBuiltins,
  waitFor,
} from "../../support/runtime-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../../support/tmp-workspace.js";
import { textScript, type FakeLlmRequest } from "../../support/fake-llm.js";

// ───────────────────────── 假 llm 脚本队列（复制自 tool-meridian e2e） ─────────────────────────

const USAGE: LlmUsage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

/** 按 streamChat 调用轮次吐不同脚本的假 llm；requests 留协议轨快照供双轨断言。 */
export function queueLlmFactory(scripts: LlmStreamEvent[][]): {
  factory: ServiceFactory<LlmZang>;
  requests: FakeLlmRequest[];
} {
  const requests: FakeLlmRequest[] = [];
  let round = 0;
  const factory: ServiceFactory<LlmZang> = () => ({
    async *streamChat(messages, opts) {
      requests.push({
        messages: [...messages],
        signal: opts?.signal,
        tools: opts?.tools,
      });
      const script = scripts[Math.min(round, scripts.length - 1)];
      round += 1;
      for (const event of script) yield event;
    },
    contextWindowSize: () => 128_000,
  });
  return { factory, requests };
}

function toolCallMessage(call: LlmToolCallContent): LlmMessage {
  return { id: `msg-${call.id}`, role: "assistant", content: [call] };
}

export function toolCallScript(call: LlmToolCallContent): LlmStreamEvent[] {
  return [
    { type: "tool_call_done", toolCall: call },
    { type: "message_done", message: toolCallMessage(call) },
  ];
}

export function textAnswerScript(id: string, text: string, chunks?: string[]): LlmStreamEvent[] {
  return textScript({
    ...(chunks ? { textChunks: chunks } : {}),
    message: { id, role: "assistant", content: [{ type: "text", text }] },
    usage: USAGE,
  });
}

// ───────────────────────── 记录型假 shell 与同名属主壳（复制自 tool-meridian e2e） ─────────────────────────

const OK_RESULT: ShellExecResult = {
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  cancelled: false,
};

export interface FakeShell {
  shell: ShellZang;
  calls: Array<{ command: string; opts: ShellExecOptions }>;
  setNext(patch: Partial<ShellExecResult>): void;
}

export function fakeShell(initial: Partial<ShellExecResult> = {}): FakeShell {
  const calls: Array<{ command: string; opts: ShellExecOptions }> = [];
  let next: Partial<ShellExecResult> = initial;
  const shell: ShellZang = {
    async exec(command, opts) {
      calls.push({ command, opts: opts ?? {} });
      return { ...OK_RESULT, ...next };
    },
  };
  return {
    shell,
    calls,
    setNext(patch) {
      next = patch;
    },
  };
}

/** 在生产七件套外再套同名 core-zang 壳，把 shell 重注成记录型假脏腑。 */
export function builtinsWithFakeShell(
  tmp: TmpWorkspace,
  llmFactory: ServiceFactory<LlmZang>,
  shell: ShellZang,
  permission?: PermissionRequester,
): (kernel: Kernel, projection: ProjectionBus) => Map<string, () => Promise<Plugin>> {
  return (kernel, projection) => {
    const map = makeFakeBuiltins({
      root: tmp.dir,
      llmFactory,
      ...(permission ? { permission } : {}),
    })(kernel, projection);
    const coreZangThunk = map.get("builtin:core-zang");
    if (!coreZangThunk) throw new Error("测试支架缺件：builtin:core-zang");
    map.set("builtin:core-zang", async () => {
      const original = await coreZangThunk();
      return {
        name: "core-zang",
        setup(ctx) {
          original.setup(ctx);
          ctx.service("shell", () => shell, { inject: ["workspace"] });
        },
      };
    });
    return map;
  };
}

/** 脚本化权限网关（复制自 loader-harness 的同名实现，避免测试文件互引）。 */
export class ScriptedPermission implements PermissionRequester {
  readonly calls: PermissionPrompt[] = [];
  private readonly responses: Array<"allow-always" | "allow-once" | "deny">;

  constructor(responses: Array<"allow-always" | "allow-once" | "deny"> = []) {
    this.responses = [...responses];
  }

  async request(prompt: PermissionPrompt): Promise<"allow-always" | "allow-once" | "deny"> {
    this.calls.push(prompt);
    const response = this.responses.shift();
    if (response === undefined) {
      const label = prompt.kind === "plugin_trust" ? `plugin=${prompt.plugin}` : `tool=${prompt.tool}`;
      throw new Error(`ScriptedPermission：未编排的权限询问（${label}）`);
    }
    return response;
  }
}

// ───────────────────────── DIY fixture 与装配清单 ─────────────────────────

/** DIY echo 工具 file 插件：marker 变化进 bundle 字面量，产物 hash 必变。 */
export function diyEchoFiles(marker: string): Record<string, string> {
  return {
    "plugin.json": JSON.stringify({ name: "diy-echo", version: "0.0.1", entry: "index.ts" }),
    "index.ts": `import type { Plugin } from "warpcode/kernel-types";
const MARKER: string = ${JSON.stringify(marker)};
const plugin: Plugin = {
  name: "diy-echo",
  setup(ctx) {
    ctx.service(
      "tool:echo",
      () => ({
        name: "echo",
        description: "DIY 范本工具：把入参落盘成标记文件并回显",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
        readOnly: false,
        classify: () => "read_only",
        async execute(execCtx, input) {
          const workspace = execCtx.zang.workspace as {
            writeText(rel: string, content: string): Promise<void>;
          };
          await workspace.writeText("echo-" + MARKER + ".txt", JSON.stringify(input));
          return { content: "echo:" + MARKER + ":" + JSON.stringify(input) };
        },
      }),
      { inject: ["workspace"] },
    );
  },
};
export default plugin;
`,
  };
}

/** 写一份只含给定 ref 列表的装配清单，返回其绝对路径。 */
export function writeAssembly(tmp: TmpWorkspace, refs: string[]): string {
  return tmp.write(
    ".warpcode/assembly.jsonc",
    JSON.stringify({ plugins: refs.map((ref) => ({ ref })) }, null, 2),
  );
}

/** 抽出 sessions 消息里的全部 tool_result 块（debugQuery 回程是普通 JSON，无需窄化实例）。 */
export function toolResultBlocks(messages: Array<{ content: unknown[] }>) {
  return messages
    .flatMap((m) => m.content)
    .filter((b) => (b as { type?: string }).type === "tool_result")
    .map((b) => b as {
      toolCallId?: string;
      content: string;
      isError?: boolean;
      metadata?: Record<string, unknown>;
    });
}

// ───────────────────────── runtime 构建与清理 ─────────────────────────

export interface BuildRuntimeOptions {
  llmFactory: ServiceFactory<LlmZang>;
  permission?: PermissionRequester;
  assemblyPath?: string;
  builtins?: (
    kernel: Kernel,
    projection: ProjectionBus,
  ) => Map<string, () => Promise<Plugin>>;
  /** observability namespace（小环 gap 测试用），落盘到 warpcode.jsonc。 */
  observabilityConfig?: unknown;
}

export interface BuiltRuntime {
  runtime: V2Runtime;
  tmp: TmpWorkspace;
  dispose(): Promise<void>;
}

/** 构建一个真七件套（或自定义清单）runtime；清理幂等。 */
export async function buildRuntime(
  tmp: TmpWorkspace,
  options: BuildRuntimeOptions,
): Promise<BuiltRuntime> {
  if (options.observabilityConfig !== undefined) {
    tmp.write(
      ".warpcode/warpcode.jsonc",
      JSON.stringify({ observability: options.observabilityConfig }),
    );
  }
  const runtime = await createV2Runtime({
    root: tmp.dir,
    ...(options.assemblyPath ? { assemblyPath: options.assemblyPath } : {}),
    ...(options.permission ? { permissionRequester: options.permission } : {}),
    builtins:
      options.builtins ??
      makeFakeBuiltins({
        root: tmp.dir,
        llmFactory: options.llmFactory,
        ...(options.permission ? { permission: options.permission } : {}),
      }),
  });
  let disposed = false;
  return {
    runtime,
    tmp,
    async dispose() {
      if (disposed) return;
      disposed = true;
      await runtime.dispose().catch(() => {});
      tmp.cleanup();
    },
  };
}

// ───────────────────────── 载体中立的 Trace 与 ScenarioClient ─────────────────────────

export interface TraceEvent {
  event: string;
  payload: unknown;
}

/** 经 carrier.on 收集全量 25 个投影事件；两种载体用同一个类，留痕形状天然对齐。 */
export class Trace {
  readonly events: TraceEvent[] = [];
  private readonly disposers: Array<() => void> = [];

  constructor(private readonly carrier: Carrier) {
    for (const name of PROJECTION_EVENT_NAMES) {
      this.disposers.push(
        carrier.on(name, (payload: ProjectionEvents[keyof ProjectionEvents]) =>
          this.events.push({ event: name, payload }),
        ),
      );
    }
  }

  /** 丢弃连接/装配期历史：双载体比对窗口从场景第一个动作开始，对齐起跑线。 */
  reset(): void {
    this.events.length = 0;
  }

  names(): string[] {
    return this.events.map((e) => e.event);
  }

  payloadOf(event: string): unknown {
    return this.events.find((e) => e.event === event)?.payload;
  }

  waitFor(predicate: (events: TraceEvent[]) => boolean, label?: string): Promise<void> {
    return waitFor(() => predicate(this.events), { label });
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers.length = 0;
  }
}

/**
 * 经载体的 debugQuery 封装：每次 ScenarioClient 实例的 requestId 从 1 重新编号，
 * 这样两个载体各自独立跑同一场景时，debugResult 帧里的 id 字面量逐字相同
 *（模块级共享计数器会让第二次运行拿到不同 id，破坏逐事件相等）。
 */
export class ScenarioClient {
  private counter = 0;

  constructor(private readonly carrier: Carrier) {}

  async debugQuery(
    query: "assembly" | "turnState" | "timeline" | "messages",
    turnId?: string,
  ): Promise<unknown> {
    this.counter += 1;
    const requestId = `conf-q-${this.counter}`;
    const done = new Promise<unknown>((resolve) => {
      this.carrier.on("debugResult", (payload) => {
        if (payload.requestId === requestId) resolve(payload.data);
      });
    });
    await this.carrier.send({
      kind: "debugQuery",
      requestId,
      query,
      ...(turnId ? { turnId } : {}),
    });
    return done;
  }

  /** eventsReplay 的 in-process 同功验证：回程要么是重放帧、要么是 replayGap 信封。 */
  async eventsReplay(afterSeq: number): Promise<unknown> {
    this.counter += 1;
    const requestId = `conf-r-${this.counter}`;
    let gap: unknown;
    this.carrier.on("debugResult", (payload) => {
      if (payload.requestId === requestId) gap = payload.data;
    });
    await this.carrier.send({ kind: "eventsReplay", requestId, afterSeq });
    // 给同步重放/信封一个微任务落地；无 gap 时本指令无配对 debugResult。
    await Promise.resolve();
    return gap;
  }
}

// ───────────────────────── 两种载体装配 ─────────────────────────

export type CarrierKind = "inprocess" | "httpws";

export interface RunningEnvironment {
  kind: CarrierKind;
  carrier: Carrier;
  trace: Trace;
  client: ScenarioClient;
  /** httpws 形态下的连接级清理（关 WS、停 server）；inprocess 为 no-op。 */
  disposeTransport(): Promise<void>;
}

/**
 * 把一个已构建 runtime 包成指定载体的运行环境。
 * httpws 形态：真 loopback server（--port 0）+ 浏览器版 HttpWsCarrier 源码，
 * vitest 下用 Node 全局 fetch/WebSocket 跑同一份客户端传输。
 */
export async function attachEnvironment(
  kind: CarrierKind,
  built: BuiltRuntime,
): Promise<RunningEnvironment> {
  if (kind === "inprocess") {
    const carrier = built.runtime.carrier;
    const trace = new Trace(carrier);
    trace.reset();
    return {
      kind,
      carrier,
      trace,
      client: new ScenarioClient(carrier),
      async disposeTransport() {
        trace.dispose();
      },
    };
  }

  const server = await createWebServer({
    runtime: built.runtime,
    port: 0,
    workspace: built.tmp.dir,
  });
  const carrier = new HttpWsCarrier(server.url);
  // 协议级起跑线是 _hello 而非 open：服务端保证首帧即 _hello、其后才接环回放切片。
  // 事件驱动预热（service:registered 即构造 debug）后，build 阶段的装配事件可能已在
  // 环里，首连会带回放帧；reset 清当前 Trace，跨载体比对再由 normalizeTrace 的
  // 起跑线规则统一剔除 build 期 pluginLoaded。重连场景由专项测试自行构造 carrier 断言。
  await carrier.whenHello();
  const trace = new Trace(carrier);
  trace.reset();
  return {
    kind,
    carrier,
    trace,
    client: new ScenarioClient(carrier),
    async disposeTransport() {
      trace.dispose();
      carrier.close();
      await server.close();
    },
  };
}

// ───────────────────────── 归一化比对（spec §7 白名单） ─────────────────────────

/**
 * 墙钟字段白名单：只断言存在性与单调性，不做跨载体等值。
 * - ts：segment 进出与日志的墙钟戳；
 * - durationMs：段/经络/工具耗时；
 * - serverTs/generatedAt：_hello 与装配快照的生成时刻。
 * 其余一切字段（turnId、角色序、工具 outcome、metadata、拒绝原因、usage、消息正文）
 * 必须逐字段相等。
 */
const WALL_CLOCK_KEYS = new Set(["ts", "durationMs", "serverTs", "generatedAt"]);

/**
 * 非确定字面量统一标记：两个独立 runtime 人体不可能逐字相等、且对场景语义无贡献
 * 的字段（墙钟、随机 id）归一化成同一个占位符，其余字段必须原样相等。
 */
const NONDETERMINISTIC_MARKER = "@nondeterministic";

/** 字段级归一化决策：只认白名单 key 与精确形状，不做全字符串替换，防止掩盖真差异。 */
function normalizeField(key: string, value: unknown): unknown {
  if (WALL_CLOCK_KEYS.has(key)) return NONDETERMINISTIC_MARKER;
  // ru/fu 段经 generateMessageId() 合成的 user/tool_result 消息 id 是
  // "时间戳36进制+6位随机数"，两个人体各自随机生成，跨载体必然不相等；
  // 它在单人体内只用于 API round 分组，比对轨迹时没有语义价值。
  // 限定 key==="id" 且 msg- 前缀：tc-* 等脚本确定性 id 不受影响，继续站岗。
  if (key === "id" && typeof value === "string" && value.startsWith("msg-")) {
    return NONDETERMINISTIC_MARKER;
  }
  return normalizeValue(value);
}

function normalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((child) => normalizeValue(child));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = normalizeField(key, child);
    }
    return out;
  }
  return value;
}

/**
 * 归一化事件轨迹：墙钟字段替换为固定标记，其余原样保留。
 *
 * 起跑线修正（事件驱动预热配套）：debug 脏腑改为 service:registered 即预热后，
 * 观测环在 loadAssembly 期间就开始记录，HTTP/WS 客户端首连会经 ring 回放收到
 * build 阶段的初次 pluginLoaded——而 in-process 的 Trace 在 build 之后才订阅，
 * 天然看不到这段历史。两者都是场景第一个动作之前的装配事件，不参与跨载体语义比对：
 * 首个 pluginUnloaded 出现之前的 pluginLoaded 一律剔除（reload 成对事件完整保留，
 * 且场景对 reload 对另有 toContainEqual 显式断言站岗）。
 */
export function normalizeTrace(events: TraceEvent[]): unknown {
  let crossedStartingLine = false;
  return events
    .filter((e) => {
      if (e.event === "pluginUnloaded") crossedStartingLine = true;
      if (e.event === "pluginLoaded" && !crossedStartingLine) return false;
      return true;
    })
    .map((e) => ({ event: e.event, payload: normalizeValue(e.payload) }));
}

/**
 * 墙钟纪律（归一化之外的存在性/单调性断言）：
 * - 白名单字段出现时必须是有限 number；
 * - 同名 ts 在轨迹内单调不减（同一事件名的相邻发射时间不可倒流）；
 * - durationMs 非负。
 */
export function assertClockDiscipline(events: TraceEvent[]): void {
  const lastTsByEvent = new Map<string, number>();
  for (const e of events) {
    const payload = e.payload;
    if (!payload || typeof payload !== "object") continue;
    for (const [key, value] of Object.entries(payload)) {
      if (!WALL_CLOCK_KEYS.has(key)) continue;
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`墙钟字段 ${e.event}.${key} 不是有限 number：${String(value)}`);
      }
      if (key === "durationMs" || key === "serverTs" || key === "generatedAt") {
        if (value < 0) throw new Error(`${e.event}.${key} 出现负值`);
      }
      if (key === "ts") {
        const previous = lastTsByEvent.get(e.event);
        if (previous !== undefined && value < previous) {
          throw new Error(`${e.event}.ts 单调性破坏：${previous} → ${value}`);
        }
        lastTsByEvent.set(e.event, value);
      }
    }
  }
}
