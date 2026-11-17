/**
 * 工具脉 runtime 端到端：规格 §14.2 六个验收 scenario 的正门测试。
 *
 * 与两个近邻测试文件的分工：
 * - meridian-e2e.test.ts：内核级，手工造 qi/手工 while 循环，验证工具脉编排机制本身；
 * - runtime/runtime.e2e.test.ts：α2 五场景，默认人体的通用 turn 生命周期；
 * - 本文件：六个 scenario 全部经唯一公开面 createV2Runtime 驱动（carrier 指令进、
 *   投影事件出），loader 单轨装配、turn-runner while、sessions 落桶全走生产代码，
 *   只有 llm 脏腑（同名属主替换）与个别场景的 shell 脏腑是测试替身。
 *
 * 纪律：场景 4 的"内核零改动"不使用 git diff 断言——本分支工作树本身是脏的，
 * diff 无法区分 α3 在途改动与 DIY 行为；改为把 DIY 插件的全部副作用收敛到
 * tmpworkspace 里的标记文件，以文件内容作为效果证据（测试全程不写 src/）。
 */
import { describe, expect, it } from "vitest";
import { utimesSync } from "node:fs";
import type {
  LlmMessage,
  LlmStreamEvent,
  LlmToolCallContent,
  LlmUsage,
} from "../../../src/llm/provider.js";
import type { Kernel, Plugin, ServiceFactory, TurnState } from "../../../src/v2/kernel/index.js";
import { TypedEventBus } from "../../../src/v2/kernel/index.js";
import type { LlmZang } from "../../../src/v2/plugins/core-zang/llm.js";
import type { SessionsZang } from "../../../src/v2/plugins/core-zang/sessions.js";
import type {
  ShellExecOptions,
  ShellExecResult,
  ShellZang,
} from "../../../src/v2/plugins/core-zang/shell.js";
import {
  createV2Runtime,
  PROJECTION_EVENT_NAMES,
  type PermissionRequester,
  type ProjectionBus,
  type ProjectionEvents,
  type V2Runtime,
} from "../../../src/v2/runtime/index.js";
import { PermissionGate } from "../../../src/v2/runtime/permission-gate.js";
import { ScriptedPermission } from "../support/loader-harness.js";
import {
  collectProjection,
  makeFakeBuiltins,
  waitFor,
} from "../support/runtime-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import {
  textScript,
  type FakeLlmRequest,
} from "../support/fake-llm.js";

const USAGE: LlmUsage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

// 事件名统一引用契约层冻结常量 PROJECTION_EVENT_NAMES（β2 起单一事实源），
// 与 runtime.e2e.test.ts 共用同一张表，不再手抄副本。

interface CollectedEvent {
  event: string;
  payload: unknown;
}

/**
 * 按调用轮次吐不同脚本的假 llm 工厂：turn-runner 的 while 每跑一遍中脉就触发一次
 * streamChat，多 step turn 靠 round 下标切换"先工具、后总结"的脚本。
 * 每次请求留快照（messages 拷贝 + 协议轨 tools + signal），供双轨与折回断言。
 */
function queueLlmFactory(scripts: LlmStreamEvent[][]): {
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
      // 脚本耗尽后复用最后一个：防御性兜底，正常断言面里轮次数与脚本数精确对齐。
      const script = scripts[Math.min(round, scripts.length - 1)];
      round += 1;
      for (const event of script) yield event;
    },
    contextWindowSize: () => 128_000,
  });
  return { factory, requests };
}

/** 只含 tool_call 块的 assistant 完整消息（fu 段落桶的 decision.message）。 */
function toolCallMessage(call: LlmToolCallContent): LlmMessage {
  return { id: `msg-${call.id}`, role: "assistant", content: [call] };
}

/** 工具调用脚本：tool_call_done 事件 + 携带同块的 message_done。 */
function toolCallScript(call: LlmToolCallContent): LlmStreamEvent[] {
  return [
    { type: "tool_call_done", toolCall: call },
    { type: "message_done", message: toolCallMessage(call) },
  ];
}

/** 纯文本回答脚本（可带分片与 usage）。 */
function textAnswerScript(id: string, text: string, chunks?: string[]): LlmStreamEvent[] {
  return textScript({
    ...(chunks ? { textChunks: chunks } : {}),
    message: { id, role: "assistant", content: [{ type: "text", text }] },
    usage: USAGE,
  });
}

/** 经内核快照读 sessions 桶（与生产路由同序：preheat → snapshot → release）。 */
async function readSessionMessages(kernel: Kernel, turnId: string): Promise<LlmMessage[]> {
  await kernel.preheat("sessions");
  const snap = kernel.snapshot();
  try {
    return (snap.zang.sessions as SessionsZang).getMessages(turnId);
  } finally {
    snap.release();
  }
}

/** 抽出 sessions 消息里的全部 tool_result 块。 */
function toolResultBlocks(messages: LlmMessage[]) {
  return messages
    .flatMap((m) => m.content)
    .filter((b) => b.type === "tool_result")
    .map((b) => b as Extract<LlmMessage["content"][number], { type: "tool_result" }>);
}

const OK_RESULT: ShellExecResult = {
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  cancelled: false,
};

/** 记录型假 shell 脏腑：记录每次 exec 入参，结果可按用例覆写（零真实进程）。 */
function fakeShell(initial: Partial<ShellExecResult> = {}) {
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
    setNext(patch: Partial<ShellExecResult>) {
      next = patch;
    },
  };
}

/**
 * 在 makeFakeBuiltins 生产七件套外面再套一层同名 core-zang 壳：
 * 先跑原 setup（含假 llm 同属主替换），再以同属主身份把 shell 重注成记录型假脏腑。
 * inject 与生产注册一致（["workspace"]），构造拓扑不被破坏。
 */
function builtinsWithFakeShell(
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
        // 名字必须保持 core-zang：同名同属主才允许替换 shell record。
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

interface StartedRuntime {
  runtime: V2Runtime;
  tmp: TmpWorkspace;
  events: CollectedEvent[];
}

/** 标准启动：临时工作区 + 可换 llm/shell/装配清单/权限回路，返回 runtime 与全量事件留痕。 */
async function startRuntime(
  tmp: TmpWorkspace,
  options: {
    llmFactory: ServiceFactory<LlmZang>;
    permission?: PermissionRequester;
    assemblyPath?: string;
    builtins?: (
      kernel: Kernel,
      projection: ProjectionBus,
    ) => Map<string, () => Promise<Plugin>>;
  },
): Promise<StartedRuntime> {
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
  // 订阅在启动之后：装载期事件不在本文件断言面（DIY 场景改由信任记录与副作用侧证）。
  const events = collectProjection(runtime.carrier, PROJECTION_EVENT_NAMES);
  return { runtime, tmp, events };
}

const eventNames = (events: CollectedEvent[]): string[] => events.map((e) => e.event);
const payloadOf = (events: CollectedEvent[], event: string): unknown =>
  events.find((e) => e.event === event)?.payload;

/** DIY echo 工具 file 插件 fixture：marker 变化进 bundle 字面量，产物 hash 必变。 */
function diyEchoFiles(marker: string): Record<string, string> {
  return {
    "plugin.json": JSON.stringify({ name: "diy-echo", version: "0.0.1", entry: "index.ts" }),
    // 注意：fixture 字符串只经 esbuild 转译（不做类型检查），隐式 any 与现有
    // diy-marker fixture 同纪律；type-only import 编译期擦除，无需运行时模块解析。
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
        // 非只读工具的只读分级逃生口：classify 产 read_only 时权限针自动放行，
        // 与 bash 的 git status 子命令同一条机制路径。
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

/** DIY 嵌套探针 file 插件：在工具脉 after:record 针里尝试进入第三级异名经络。 */
function diyNestedFiles(): Record<string, string> {
  return {
    "plugin.json": JSON.stringify({ name: "diy-nested", version: "0.0.1", entry: "index.ts" }),
    "index.ts": `import type { Plugin } from "warpcode/kernel-types";
const plugin: Plugin = {
  name: "diy-nested",
  setup(ctx) {
    // 第三级异名经络拓扑：本场景里它永远不该被成功进入。
    ctx.defineMeridian("inner", ["noop"]);
    ctx.segment("inner", "noop", () => {});
    // 工具 execute 的接触面只有 signal/zang/turnId，拿不到 qi；针处理器携带 qi，
    // 是 DIY 侧尝试嵌套经络的真实接触面。after:record 仍处于工具脉 depth=2 之内。
    ctx.on("tool", "after:record", { kind: "observe" }, async (qi, next) => {
      const state = qi.toolExecution;
      if (state && state.call && state.call.name === "nested") {
        await ctx.runMeridian("inner", qi);
      }
      await next();
    });
    ctx.service("tool:nested", () => ({
      name: "nested",
      description: "试图进入第三级经络的工具",
      inputSchema: { type: "object", properties: {} },
      readOnly: true,
      async execute() {
        return { content: "unreachable" };
      },
    }));
  },
};
export default plugin;
`,
  };
}

/** 写一份只含给定 ref 列表的装配清单，返回其绝对路径。 */
function writeAssembly(tmp: TmpWorkspace, refs: string[]): string {
  return tmp.write(
    ".warpcode/assembly.jsonc",
    JSON.stringify({ plugins: refs.map((ref) => ({ ref })) }, null, 2),
  );
}

describe("v2 工具脉 runtime 端到端（规格 §14.2 六 scenario）", () => {
  it("场景1：read_file + 总结多 step turn——事件序、sessions 配对、两轮 step 全部合法", async () => {
    const tmp = makeTmpWorkspace();
    tmp.write("notes.txt", "Warpcode α3 工具脉正文\n第二行内容");
    const readCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-read-1",
      name: "read_file",
      input: { path: "notes.txt" },
    };
    const { factory, requests } = queueLlmFactory([
      [
        // 第一轮：先说一句再发工具调用，覆盖 textDelta 先于工具事件的真实流序。
        { type: "text_delta", text: "我先读文件。" },
        ...toolCallScript(readCall),
      ],
      textAnswerScript("msg-summary-1", "总结完毕。", ["文件", "总结完毕。"]),
    ]);
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, { llmFactory: factory });
      const { runtime, events } = started;

      // 内核事件留痕：验证 central(depth1) → tool(depth2) → central(depth1) 的嵌套拓扑。
      const runStarts: Array<{ meridian: string; depth: number }> = [];
      runtime.kernel.events.subscribe("meridian:run:start", (p) =>
        runStarts.push(p as { meridian: string; depth: number }),
      );

      await runtime.carrier.send({ kind: "sendUserMessage", text: "读一下 notes.txt 并总结" });

      // 事件序严格断言：一轮工具 + 一轮总结，usage 只在带 usage 的第二轮发声一次。
      // β2 起观测帧插入同一序列：六槽 segment 进出包裹业务帧，工具脉以 depth-2 嵌套
      // 在 central 槽内（自有 segment 对 + meridianRun），每个 step 的根收口补发
      // meridianRun + 累计 turnTimeline，均先于终态 statusChanged/turnComplete。
      expect(eventNames(events)).toEqual([
        "userMessageStarted",
        "turnStarted",
        "statusChanged",
        // —— step 1（工具轮）的 central 槽位 ——
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "textDelta",
        "segmentLeave",
        // 工具脉 depth-2 嵌套：外层 central 槽先 enter，工具脉自己的段在其内。
        "segmentEnter",
        "segmentEnter",
        "toolCallStarted",
        "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "toolCallFinished",
        "segmentLeave",
        "meridianRun", // 工具脉根收口（depth 2，不发 turnTimeline）
        "segmentLeave", // 包住工具脉的 central 槽离开
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "meridianRun", // central 根收口（depth 1）→ 第一版累计时间线
        "turnTimeline",
        // —— step 2（总结轮）——
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "textDelta",
        "textDelta",
        "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "usage",
        "segmentLeave",
        "meridianRun",
        "turnTimeline",
        "statusChanged",
        "turnComplete",
      ]);
      expect(payloadOf(events, "toolCallStarted")).toEqual({
        toolCallId: "tc-read-1",
        name: "read_file",
      });
      const finished = payloadOf(events, "toolCallFinished") as {
        isError: boolean;
        outputBytes: number;
        redacted: boolean;
        truncated: boolean;
      };
      expect(finished).toMatchObject({ isError: false, redacted: false, truncated: false });
      expect(finished.outputBytes).toBeGreaterThan(0);

      // step.index 走两轮：中脉两次、工具脉一次，深度恰好顶格 2。
      expect(runStarts).toEqual([
        { meridian: "central", depth: 1 },
        { meridian: "tool", depth: 2 },
        { meridian: "central", depth: 1 },
      ]);

      // sessions 桶：user → system(目录) → assistant(tool_call) → user(tool_result) → assistant(总结)。
      const messages = await readSessionMessages(runtime.kernel, "turn-1");
      expect(messages.map((m) => m.role)).toEqual([
        "user",
        "system",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(messages[1].id).toBe("tool-catalog:turn-1");
      const catalogText = (messages[1].content[0] as { text: string }).text;
      expect(catalogText).toContain("<available_tools>");
      expect(catalogText).toContain("read_file");
      expect(catalogText).toContain("bash");

      // 红线 6：每个 tool_call id 有且仅有一个配对 tool_result，正文即文件内容。
      const blocks = toolResultBlocks(messages);
      expect(blocks).toHaveLength(1);
      expect(blocks[0].toolCallId).toBe("tc-read-1");
      expect(blocks[0].content).toContain("Warpcode α3 工具脉正文");
      expect(blocks[0].isError).toBeUndefined();
      expect(blocks[0].metadata).toMatchObject({
        path: "notes.txt",
        truncated: false,
      });

      // 两次模型请求：协议轨目录含两个内置工具；第二轮请求已带上折回的 tool_result。
      expect(requests).toHaveLength(2);
      expect((requests[0].tools ?? []).map((t) => t.name).sort()).toEqual([
        "bash",
        "read_file",
      ]);
      const secondRoundBlocks = toolResultBlocks(requests[1].messages);
      expect(secondRoundBlocks).toHaveLength(1);
      expect(secondRoundBlocks[0].content).toContain("Warpcode α3 工具脉正文");

      expect(runtime.kernel.flightCount).toBe(0);
      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景2：危险 bash 安全地板硬拒绝——零 shell 调用、error outcome 折回、turn 不中断", async () => {
    const tmp = makeTmpWorkspace();
    const shell = fakeShell();
    // 空应答队列：硬拒绝若错误地发起询问，ScriptedPermission 会 loud fail。
    const permission = new ScriptedPermission([]);
    const dangerCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-rm-1",
      name: "bash",
      input: { command: "rm -rf /" },
    };
    const { factory, requests } = queueLlmFactory([
      toolCallScript(dangerCall),
      textAnswerScript("msg-after-deny", "危险命令已被拒绝。", ["危险命令已被拒绝。"]),
    ]);
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, {
        llmFactory: factory,
        permission,
        builtins: builtinsWithFakeShell(tmp, factory, shell.shell, permission),
      });
      const { runtime, events } = started;

      // 硬拒绝是工具结果而非 turn 失败：send 正常 resolve，turn 走进第二轮总结。
      await runtime.carrier.send({ kind: "sendUserMessage", text: "删库" });

      // 严格序列（β2 观测帧版）：硬拒绝在工具脉内部 short-circuit——toolCallFinished
      // 后工具脉立即 meridianRun 收口，没有正常路径里 finish 前后的段对；central 槽与
      // 根中脉的观测节奏与场景1 同构，业务帧相对次序（started→finished→text→usage）不变。
      expect(eventNames(events)).toEqual([
        "userMessageStarted",
        "turnStarted",
        "statusChanged",
        // —— step 1（工具轮，硬拒绝）——
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        // 工具脉 depth-2：拒绝路径只有一对段，started/finished 都在这对段内。
        "segmentEnter",
        "segmentEnter",
        "toolCallStarted",
        "segmentLeave",
        "toolCallFinished",
        "meridianRun", // 工具脉提前收口（无 turnTimeline：depth 2）
        "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "meridianRun", // central 根收口 → 第一版累计时间线
        "turnTimeline",
        // —— step 2（总结轮）——
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "textDelta",
        "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "usage",
        "segmentLeave",
        "meridianRun",
        "turnTimeline",
        "statusChanged",
        "turnComplete",
      ]);
      // 安全地板在权限针内 short-circuit：shell 一次都没触达，也没有任何询问。
      expect(shell.calls).toHaveLength(0);
      expect(permission.calls).toHaveLength(0);
      expect(payloadOf(events, "toolCallFinished")).toMatchObject({
        toolCallId: "tc-rm-1",
        name: "bash",
        isError: true,
      });

      const messages = await readSessionMessages(runtime.kernel, "turn-1");
      const blocks = toolResultBlocks(messages);
      expect(blocks).toHaveLength(1);
      expect(blocks[0].isError).toBe(true);
      expect(blocks[0].content).toMatch(/^Permission denied: /);
      expect(blocks[0].metadata).toMatchObject({
        reason: "dangerous_denied",
        risk: "dangerous",
      });

      // 模型下一轮确实看到拒绝结果（而不是假装命令成功）。
      expect(JSON.stringify(requests[1].messages)).toContain("Permission denied");
      expect(runtime.kernel.flightCount).toBe(0);
      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景3：脱敏先于截断、加工先于折回——sessions 桶里只见打码后的截断正文", async () => {
    const tmp = makeTmpWorkspace();
    const secret = "sk-abcdef123456";
    // 头部放密钥（验证先脱敏后截断：头段保留区里也不能留明文），尾部撑爆 64KB。
    const stdout = `${secret}\n${"x".repeat(70_000)}`;
    const shell = fakeShell({ stdout });
    // git status 分类 read_only 自动放行：空队列同时是"不该发起询问"的跳闸断言。
    const permission = new ScriptedPermission([]);
    const statusCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-git-1",
      name: "bash",
      input: { command: "git status" },
    };
    const { factory } = queueLlmFactory([
      toolCallScript(statusCall),
      textAnswerScript("msg-after-redact", "收工。"),
    ]);
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, {
        llmFactory: factory,
        permission,
        builtins: builtinsWithFakeShell(tmp, factory, shell.shell, permission),
      });
      const { runtime, events } = started;

      await runtime.carrier.send({ kind: "sendUserMessage", text: "看下状态" });

      // read_only 分级自动放行但工具照样执行，全程零询问。
      expect(shell.calls).toHaveLength(1);
      expect(permission.calls).toHaveLength(0);

      const messages = await readSessionMessages(runtime.kernel, "turn-1");
      // 模型可见面干净：整个 sessions 桶（含 assistant 的 tool_call 与折回）都找不到明文密钥。
      expect(JSON.stringify(messages)).not.toContain(secret);
      const block = toolResultBlocks(messages)[0];
      expect(block.content).toContain("sk-***");
      // 安全针截断标记带原始字节数；65536 是 safety/limits.ts 的 64KB 镜像常量。
      expect(block.content).toMatch(
        /输出超过 65536 字节，已截断；原始正文共 \d+ 字节/,
      );
      expect(block.metadata).toMatchObject({ redacted: true, truncated: true });
      expect((block.metadata?.originalBytes as number) ?? 0).toBeGreaterThan(65536);

      // 投影事件只带标志不带正文，UI 卡片与消息轨看到的是同一轮加工结果。
      expect(payloadOf(events, "toolCallFinished")).toMatchObject({
        toolCallId: "tc-git-1",
        isError: false,
        redacted: true,
        truncated: true,
      });
      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景4：DIY 新工具零内核改动——file 插件注册 tool:echo，信任+reload 后副作用随版本切换", async () => {
    const tmp = makeTmpWorkspace();
    // 自定义装配：不挂两个内置工具，注册表应只能枚举到 DIY 的 echo（前缀扫描的纯净性）。
    const assemblyPath = writeAssembly(tmp, [
      "builtin:core-zang",
      "builtin:base",
      "builtin:tool-meridian",
      "builtin:turn-runner",
      "file:diy-echo",
    ]);
    tmp.writePlugin("diy-echo", diyEchoFiles("v1"));
    // 两次 allow-always：首装一次；reload 后产物 hash 漂移再问一次。
    const permission = new ScriptedPermission(["allow-always", "allow-always"]);

    const echoCall1: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-echo-1",
      name: "echo",
      input: { text: "hello" },
    };
    const echoCall2: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-echo-2",
      name: "echo",
      input: { text: "world" },
    };
    const { factory, requests } = queueLlmFactory([
      toolCallScript(echoCall1),
      textAnswerScript("msg-echo-1", "v1 完成。"),
      toolCallScript(echoCall2),
      textAnswerScript("msg-echo-2", "v2 完成。"),
    ]);
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, {
        llmFactory: factory,
        permission,
        assemblyPath,
      });
      const { runtime, events } = started;

      // —— 信任回路真实发生且 allow-always 落盘（0600 细节归 trust 单测）。 ——
      expect(permission.calls).toHaveLength(1);
      expect(permission.calls[0].kind).toBe("plugin_trust");
      if (permission.calls[0].kind !== "plugin_trust") throw new Error("应为插件信任询问");
      expect(permission.calls[0].plugin).toBe("diy-echo");
      const stored = JSON.parse(tmp.read(".warpcode/plugins/trust.json")) as Record<
        string,
        { artifactHash: string }
      >;
      expect(stored["diy-echo"].artifactHash).toMatch(/^[0-9a-f]{64}$/);

      // —— 第一个 turn：DIY 工具被注册表枚举、经权限针自动放行并真实落盘。 ——
      await runtime.carrier.send({ kind: "sendUserMessage", text: "调 echo v1" });
      expect((requests[0].tools ?? []).map((t) => t.name)).toEqual(["echo"]);
      // 效果证据落在 tmpworkspace：全程不碰 src/，等价于"内核/base 零改动"的可观察证明。
      expect(tmp.read("echo-v1.txt")).toBe('{"text":"hello"}');
      const turn1Blocks = toolResultBlocks(await readSessionMessages(runtime.kernel, "turn-1"));
      expect(turn1Blocks[0].content).toBe('echo:v1:{"text":"hello"}');

      // —— 改插件本体（字面量进 bundle，hash 必变），mtime 拨未来保证新 outfile 文件名。 ——
      tmp.writePlugin("diy-echo", diyEchoFiles("v2"));
      const entry = tmp.path(".warpcode", "plugins", "diy-echo", "index.ts");
      utimesSync(entry, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
      await runtime.carrier.send({ kind: "pluginsReload", name: "diy-echo" });

      expect(permission.calls).toHaveLength(2);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: "pluginUnloaded",
          payload: { name: "diy-echo", ref: "file:diy-echo" },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          event: "pluginLoaded",
          payload: { name: "diy-echo", ref: "file:diy-echo" },
        }),
      );

      // —— 第二个 turn：新版本生效，旧标记文件保留、新标记文件出现。 ——
      await runtime.carrier.send({ kind: "sendUserMessage", text: "调 echo v2" });
      expect(tmp.read("echo-v2.txt")).toBe('{"text":"world"}');
      expect(tmp.read("echo-v1.txt")).toBe('{"text":"hello"}');
      const turn2Blocks = toolResultBlocks(await readSessionMessages(runtime.kernel, "turn-2"));
      expect(turn2Blocks[0].content).toBe('echo:v2:{"text":"world"}');

      // 装载面：loader 宿主例外 + 四内置 + DIY 共六个插件，工具脉与驱动均为生产版本。
      expect(runtime.kernel.listMounted().map((m) => m.name)).toEqual([
        "plugin-loader",
        "core-zang",
        "base",
        "tool-meridian",
        "turn-runner",
        "diy-echo",
      ]);
      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景5：工具脉整体可卸——无 tools 脏腑时纯文本 turn 正常，tool_calls 撞 α2 占位 loud fail 后可恢复", async () => {
    const tmp = makeTmpWorkspace();
    // 装配去掉 tool-meridian 及其工具：xing 占位段自动复出，turn-runner 条件预热跳过 tools。
    const assemblyPath = writeAssembly(tmp, [
      "builtin:core-zang",
      "builtin:base",
      "builtin:turn-runner",
    ]);
    const ghostCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-ghost-1",
      name: "ghost",
      input: {},
    };
    const { factory, requests } = queueLlmFactory([
      textAnswerScript("msg-plain-1", "纯对话没问题。"),
      toolCallScript(ghostCall),
      textAnswerScript("msg-plain-3", "恢复对话。"),
    ]);
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, { llmFactory: factory, assemblyPath });
      const { runtime, events } = started;

      expect(runtime.kernel.serviceKeys()).not.toContain("tools");

      // 纯文本 turn：无目录针、无 tools 协议字段，消息序退回 α2 的 user/assistant 两条。
      await runtime.carrier.send({ kind: "sendUserMessage", text: "先聊一句" });
      const first = await readSessionMessages(runtime.kernel, "turn-1");
      expect(first.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(requests[0].tools).toBeUndefined();
      expect(events).toContainEqual({
        event: "turnComplete",
        payload: { turnId: "turn-1", reason: "normal" },
      });

      // 工具调用：α2 xing 占位 loud fail，事件与 rejection 双路投递。
      await expect(
        runtime.carrier.send({ kind: "sendUserMessage", text: "调个不存在的工具" }),
      ).rejects.toThrow(/α2 无工具脉/);
      expect(events).toContainEqual(
        expect.objectContaining({ event: "turnError", payload: expect.objectContaining({ turnId: "turn-2" }) }),
      );

      // 互斥位与中脉其余段体不受失败影响：第三个纯文本 turn 正常收尾。
      await runtime.carrier.send({ kind: "sendUserMessage", text: "再聊一句" });
      expect(events).toContainEqual({
        event: "turnComplete",
        payload: { turnId: "turn-3", reason: "normal" },
      });
      expect(runtime.kernel.flightCount).toBe(0);
      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景6a：嵌套顶格——工具脉内尝试第三级异名经络被 depth=2 上限拒绝，turn 走错误收口", async () => {
    const tmp = makeTmpWorkspace();
    const assemblyPath = writeAssembly(tmp, [
      "builtin:core-zang",
      "builtin:base",
      "builtin:tool-meridian",
      "builtin:turn-runner",
      "file:diy-nested",
    ]);
    tmp.writePlugin("diy-nested", diyNestedFiles());
    const permission = new ScriptedPermission(["allow-always"]);
    const nestedCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-nested-1",
      name: "nested",
      input: {},
    };
    const { factory } = queueLlmFactory([toolCallScript(nestedCall)]);
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, { llmFactory: factory, permission, assemblyPath });
      const { runtime, events } = started;

      const runStarts: string[] = [];
      runtime.kernel.events.subscribe("meridian:run:start", (p) =>
        runStarts.push((p as { meridian: string }).meridian),
      );

      // NestingDepthError 在 enterDepth 同步抛出，沿工具脉→桥接段→中脉冒泡到驱动三分流。
      await expect(
        runtime.carrier.send({ kind: "sendUserMessage", text: "试试嵌套" }),
      ).rejects.toThrow(/嵌套/);

      expect(events).toContainEqual(
        expect.objectContaining({
          event: "turnError",
          payload: expect.objectContaining({ turnId: "turn-1" }),
        }),
      );
      // inner 在 enterDepth 阶段即被拒，run:start 只可能有 central/tool，flight 全部回收。
      expect(runStarts).toEqual(["central", "tool"]);
      expect(runtime.kernel.flightCount).toBe(0);
      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });

  it("场景6b：权限询问挂起时 abortTurn——turnAborted 收口、网关 Map 无泄漏、不伪造 deny 结果", async () => {
    const tmp = makeTmpWorkspace();
    // 真实 PermissionGate + 独立投影总线：本场景断言的是网关内部 pending Map，
    // 投影事件有没有人订阅不影响机制（TypedEventBus 隔离订阅者异常）。
    const gateBus = new TypedEventBus<ProjectionEvents>();
    const gate = new PermissionGate(gateBus);
    const writeCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-write-1",
      name: "bash",
      input: { command: "touch foo.txt" },
    };
    const { factory } = queueLlmFactory([
      toolCallScript(writeCall),
      textAnswerScript("msg-recover-1", "新 turn 正常。"),
    ]);
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, {
        llmFactory: factory,
        // 同一个 gate 同时承担 loader 信任回路（本场景无 file 插件，不会有信任询问）
        // 与工具脉权限针询问；createV2Runtime 内部另建的网关保持闲置。
        permission: gate,
        builtins: makeFakeBuiltins({ root: tmp.dir, llmFactory: factory, permission: gate }),
      });
      const { runtime, events } = started;

      const turn = runtime.carrier.send({ kind: "sendUserMessage", text: "建个文件" });
      // workspace_write 必发起询问：轮询等到网关里确实挂着一个未决条目再中断。
      await waitFor(() => gate.pendingCount === 1, { label: "工具授权询问挂起" });

      await runtime.carrier.send({ kind: "abortTurn" });
      await turn; // 中断收敛为正常 resolve，不是 rejection。

      // abort 监听器按 deny settle 收口条目，Map 归零、无定时器/监听器泄漏。
      expect(gate.pendingCount).toBe(0);
      expect(events).toContainEqual({ event: "turnAborted", payload: { turnId: "turn-1" } });
      expect(events.some((e) => e.event === "turnError")).toBe(false);
      // 权限针复查 abort 后直接抛 MeridianAbortError：record 被跳过，
      // sessions 里只有 user + 目录，绝不能出现伪装成"用户拒绝"的 tool_result。
      const messages = await readSessionMessages(runtime.kernel, "turn-1");
      expect(toolResultBlocks(messages)).toHaveLength(0);
      expect(events.some((e) => e.event === "toolCallFinished")).toBe(false);

      // 互斥位复位：新 turn 能启动并正常完成，网关保持空表。
      await runtime.carrier.send({ kind: "sendUserMessage", text: "再聊一句" });
      expect(events).toContainEqual({
        event: "turnComplete",
        payload: { turnId: "turn-2", reason: "normal" },
      });
      expect(gate.pendingCount).toBe(0);

      // β2 waiting_permission 接线：挂起期间状态机进入 waiting，abort 后不伪恢复
      // running，终态由 turn-runner 收口为 aborting。只截到 turnAborted 为止——
      // 本场景随后还跑了第二个正常 turn，它的 done 不属于中断 turn 的状态序列。
      const abortIdx = events.findIndex((e) => e.event === "turnAborted");
      const statuses = events
        .slice(0, abortIdx + 1)
        .filter((e) => e.event === "statusChanged")
        .map((e) => (e.payload as { state: TurnState }).state);
      expect(statuses).toContain("waiting_permission");
      expect(statuses[statuses.length - 1]).toBe("aborting");
      expect(statuses).not.toContain("done");

      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      // gateBus 是测试自建总线，PermissionGate 只 emit 不 subscribe，无监听器需要回收。
      tmp.cleanup();
    }
  });

  it("场景6c：真实询问 allow-once——waiting_permission→running 完整往返后工具照常执行、turn 正常收尾", async () => {
    const tmp = makeTmpWorkspace();
    const shell = fakeShell();
    // 脚本化放行：workspace_write 级 bash 会真实发起一次询问并被 allow-once 应答。
    const permission = new ScriptedPermission(["allow-once"]);
    const writeCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-allow-1",
      name: "bash",
      input: { command: "touch foo.txt" },
    };
    const { factory } = queueLlmFactory([
      toolCallScript(writeCall),
      // 第三参数 chunks 决定流式 textDelta；不传则只回 usage 不发文本块。
      textAnswerScript("msg-allow-1", "文件已建好。", ["文件已建好。"]),
    ]);
    let started: StartedRuntime | undefined;
    try {
      started = await startRuntime(tmp, {
        llmFactory: factory,
        permission,
        builtins: builtinsWithFakeShell(tmp, factory, shell.shell, permission),
      });
      const { runtime, events } = started;

      await runtime.carrier.send({ kind: "sendUserMessage", text: "建个文件" });

      // 严格事件序（β2 观测帧版）：waiting/running 两条状态迁移仍精确嵌在工具卡片
      // 开合之间，且都落在工具脉 depth-2 段对内部——询问挂起不会破坏段栈配对。
      expect(eventNames(events)).toEqual([
        "userMessageStarted",
        "turnStarted",
        "statusChanged", // running（turn 启动）
        // —— step 1（工具轮，真实询问）——
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        // 工具脉 depth-2 嵌套：started 后挂起询问，settle 回来才继续 finish。
        "segmentEnter",
        "segmentEnter",
        "toolCallStarted",
        "segmentLeave",
        "statusChanged", // waiting_permission（询问前）
        "statusChanged", // running（settle 后）
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "toolCallFinished",
        "segmentLeave",
        "meridianRun", // 工具脉根收口（depth 2，不发 turnTimeline）
        "segmentLeave", // 包住工具脉的 central 槽离开
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "meridianRun", // central 根收口 → 第一版累计时间线
        "turnTimeline",
        // —— step 2（总结轮）——
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "textDelta",
        "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter", "segmentLeave",
        "segmentEnter",
        "usage",
        "segmentLeave",
        "meridianRun",
        "turnTimeline",
        "statusChanged", // done（终态仍归 turn-runner）
        "turnComplete",
      ]);
      const statuses = events
        .filter((e) => e.event === "statusChanged")
        .map((e) => (e.payload as { state: TurnState }).state);
      expect(statuses).toEqual([
        "running",
        "waiting_permission",
        "running",
        "done",
      ]);

      // 询问真实发生且只有一次；放行后 shell 被触达，工具结果不是错误。
      expect(permission.calls).toHaveLength(1);
      expect(permission.calls[0]).toMatchObject({ kind: "tool_confirm", tool: "bash" });
      expect(shell.calls).toHaveLength(1);
      expect(payloadOf(events, "toolCallFinished")).toMatchObject({
        toolCallId: "tc-allow-1",
        name: "bash",
        isError: false,
      });

      const messages = await readSessionMessages(runtime.kernel, "turn-1");
      const blocks = toolResultBlocks(messages);
      expect(blocks).toHaveLength(1);
      // 消息轨约定：成功的 tool_result 省略 isError（只有失败写 true），
      // 与场景1 的成功块断言同型；显式布尔只存在于 toolCallFinished 投影事件。
      expect(blocks[0].isError).toBeUndefined();
      await runtime.dispose();
    } finally {
      await started?.runtime.dispose().catch(() => {});
      tmp.cleanup();
    }
  });
});
