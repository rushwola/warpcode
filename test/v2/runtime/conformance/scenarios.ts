/**
 * 双载体符合性场景集（β2 M2b，spec §7）。
 *
 * 六个场景迁移自 α3 两份 runtime-e2e（多 step turn、硬拒绝、脱敏截断、工具脉可卸、
 * 授权挂起 abort、DIY file 插件），迁移规则：
 * - 驱动与断言只经 Carrier（send/on）+ ScenarioClient（debugQuery 封装），
 *   不直读内核/zang；旧 e2e 的 readSessionMessages 全部换成 debugQuery:"messages"；
 * - 替身句柄（shell.calls、llmRequests、permission.calls、tmp 文件效果）保留——
 *   它们长在内核侧，两种载体跑的是同一套生产内核，读替身不违载体中立；
 * - 严格事件序断言放在 debugQuery 之前取样（查询回程帧会追加在轨迹尾部，
 *   双载体追加位置一致，归一化比对时仍逐事件相等）。
 */
import { expect } from "vitest";
import { utimesSync } from "node:fs";
import type { LlmMessage, LlmToolCallContent } from "../../../../src/llm/provider.js";
import { TypedEventBus } from "../../../../src/v2/kernel/index.js";
import type { ProjectionEvents } from "../../../../src/v2/contract/events.js";
import { PermissionGate } from "../../../../src/v2/runtime/permission-gate.js";
import { makeFakeBuiltins } from "../../support/runtime-harness.js";
import { makeTmpWorkspace } from "../../support/tmp-workspace.js";
import {
  builtinsWithFakeShell,
  diyEchoFiles,
  fakeShell,
  queueLlmFactory,
  ScriptedPermission,
  textAnswerScript,
  toolCallScript,
  toolResultBlocks,
  writeAssembly,
  buildRuntime,
  type BuiltRuntime,
  type FakeShell,
  type RunningEnvironment,
  type ScenarioClient,
  type Trace,
} from "./harness.js";
import type { FakeLlmRequest } from "../../support/fake-llm.js";

export interface ScenarioHandles {
  llmRequests: FakeLlmRequest[];
  /**
   * 权限回路句柄：ScriptedPermission（断言 calls）或真实 PermissionGate
   *（断言 pendingCount），各场景按自己的 build 形态收窄，故这里宽化为 unknown。
   */
  permission: unknown;
  shellCalls?: FakeShell["calls"];
}

export interface BuiltScenario {
  built: BuiltRuntime;
  handles: ScenarioHandles;
}

export interface ConformanceScenario {
  name: string;
  build(): Promise<BuiltScenario>;
  run(env: RunningEnvironment, built: BuiltScenario): Promise<void>;
}

// ───────────────────────── 通用小工具 ─────────────────────────

function waitTurnComplete(trace: Trace, turnId: string): Promise<void> {
  return trace.waitFor(
    (events) =>
      events.some(
        (e) =>
          e.event === "turnComplete" &&
          (e.payload as { turnId?: string }).turnId === turnId,
      ),
    `等待 ${turnId} turnComplete`,
  );
}

function waitTurnAborted(trace: Trace, turnId: string): Promise<void> {
  return trace.waitFor(
    (events) =>
      events.some(
        (e) =>
          e.event === "turnAborted" &&
          (e.payload as { turnId?: string }).turnId === turnId,
      ),
    `等待 ${turnId} turnAborted`,
  );
}

function waitTurnError(trace: Trace, turnId: string): Promise<void> {
  return trace.waitFor(
    (events) =>
      events.some(
        (e) =>
          e.event === "turnError" &&
          (e.payload as { turnId?: string }).turnId === turnId,
      ),
    `等待 ${turnId} turnError`,
  );
}

/** 经载体 debugQuery 取指定 turn 的 sessions 消息（替代旧 e2e 的内核快照直读）。 */
async function messagesOf(client: ScenarioClient, turnId: string): Promise<LlmMessage[]> {
  const data = (await client.debugQuery("messages", turnId)) as {
    available: boolean;
    messages: LlmMessage[];
  };
  if (!data.available) throw new Error("观测人体缺席：messages 查询不可用");
  return data.messages;
}

// ───────────────────────── 场景 1：多 step turn ─────────────────────────

const scenarioMultiStep: ConformanceScenario = {
  name: "场景1 read_file + 总结多 step turn",

  async build() {
    const tmp = makeTmpWorkspace("warpcode-conf-1-");
    tmp.write("notes.txt", "Warpcode β2 双载体正文\n第二行内容");
    const readCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-read-1",
      name: "read_file",
      input: { path: "notes.txt" },
    };
    const { factory, requests } = queueLlmFactory([
      [{ type: "text_delta", text: "我先读文件。" }, ...toolCallScript(readCall)],
      textAnswerScript("msg-summary-1", "总结完毕。", ["文件", "总结完毕。"]),
    ]);
    const built = await buildRuntime(tmp, { llmFactory: factory });
    return { built, handles: { llmRequests: requests, permission: { calls: [] } } };
  },

  async run(env, { handles }) {
    const { carrier, trace, client } = env;
    await carrier.send({ kind: "sendUserMessage", text: "读一下 notes.txt 并总结" });
    await waitTurnComplete(trace, "turn-1");

    // 严格事件序：β2 观测帧版（与 tool-meridian e2e 场景1 同序），查询前取样。
    // dogfood 增补：userMessageStarted 领头，携带用户文本（双载体逐字段相等由
    // normalizeTrace 站岗——载荷只有 turnId/text，无墙钟或随机字段）。
    expect(trace.names()).toEqual([
      "userMessageStarted",
      "turnStarted",
      "statusChanged",
      "segmentEnter", "segmentLeave",
      "segmentEnter", "segmentLeave",
      "segmentEnter",
      "textDelta",
      "segmentLeave",
      "segmentEnter",
      "segmentEnter",
      "toolCallStarted",
      "segmentLeave",
      "segmentEnter", "segmentLeave",
      "segmentEnter",
      "toolCallFinished",
      "segmentLeave",
      "meridianRun",
      "segmentLeave",
      "segmentEnter", "segmentLeave",
      "segmentEnter", "segmentLeave",
      "meridianRun",
      "turnTimeline",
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
    expect(trace.payloadOf("toolCallStarted")).toEqual({
      toolCallId: "tc-read-1",
      name: "read_file",
    });
    const finished = trace.payloadOf("toolCallFinished") as {
      isError: boolean;
      outputBytes: number;
      redacted: boolean;
      truncated: boolean;
    };
    expect(finished).toMatchObject({ isError: false, redacted: false, truncated: false });
    expect(finished.outputBytes).toBeGreaterThan(0);

    // sessions 桶经载体查询：user → system(目录) → assistant(tool_call) → user(result) → assistant。
    const messages = await messagesOf(client, "turn-1");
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

    const blocks = toolResultBlocks(messages);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].toolCallId).toBe("tc-read-1");
    expect(blocks[0].content).toContain("Warpcode β2 双载体正文");
    expect(blocks[0].isError).toBeUndefined();
    expect(blocks[0].metadata).toMatchObject({ path: "notes.txt", truncated: false });

    // 替身句柄：两轮模型请求，协议轨目录与折回 tool_result 双载体一致。
    expect(handles.llmRequests).toHaveLength(2);
    expect((handles.llmRequests[0].tools ?? []).map((t) => t.name).sort()).toEqual([
      "bash",
      "read_file",
    ]);
    const secondRoundBlocks = toolResultBlocks(handles.llmRequests[1].messages);
    expect(secondRoundBlocks).toHaveLength(1);
    expect(secondRoundBlocks[0].content).toContain("Warpcode β2 双载体正文");
  },
};

// ───────────────────────── 场景 2：危险 bash 硬拒绝 ─────────────────────────

const scenarioHardDeny: ConformanceScenario = {
  name: "场景2 危险 bash 安全地板硬拒绝",

  async build() {
    const tmp = makeTmpWorkspace("warpcode-conf-2-");
    const shell = fakeShell();
    // 空应答队列：硬拒绝若误发询问，ScriptedPermission 会 loud fail。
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
    const built = await buildRuntime(tmp, {
      llmFactory: factory,
      permission,
      builtins: builtinsWithFakeShell(tmp, factory, shell.shell, permission),
    });
    return {
      built,
      handles: { llmRequests: requests, permission, shellCalls: shell.calls },
    };
  },

  async run(env, { handles }) {
    const { carrier, trace, client } = env;
    await carrier.send({ kind: "sendUserMessage", text: "删库" });
    await waitTurnComplete(trace, "turn-1");

    expect(trace.names()).toEqual([
      "userMessageStarted",
      "turnStarted",
      "statusChanged",
      "segmentEnter", "segmentLeave",
      "segmentEnter", "segmentLeave",
      "segmentEnter", "segmentLeave",
      "segmentEnter",
      "segmentEnter",
      "toolCallStarted",
      "segmentLeave",
      "toolCallFinished",
      "meridianRun",
      "segmentLeave",
      "segmentEnter", "segmentLeave",
      "segmentEnter", "segmentLeave",
      "meridianRun",
      "turnTimeline",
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
    // 安全地板在权限针内 short-circuit：shell 零触达、询问零发起。
    expect(handles.shellCalls).toHaveLength(0);
    expect((handles.permission as ScriptedPermission).calls).toHaveLength(0);
    expect(trace.payloadOf("toolCallFinished")).toMatchObject({
      toolCallId: "tc-rm-1",
      name: "bash",
      isError: true,
    });

    const blocks = toolResultBlocks(await messagesOf(client, "turn-1"));
    expect(blocks).toHaveLength(1);
    expect(blocks[0].isError).toBe(true);
    expect(blocks[0].content).toMatch(/^Permission denied: /);
    expect(blocks[0].metadata).toMatchObject({
      reason: "dangerous_denied",
      risk: "dangerous",
    });
    expect(JSON.stringify(handles.llmRequests[1].messages)).toContain("Permission denied");
  },
};

// ───────────────────────── 场景 3：脱敏先于截断 ─────────────────────────

const scenarioRedaction: ConformanceScenario = {
  name: "场景3 脱敏先于截断、加工先于折回",

  async build() {
    const tmp = makeTmpWorkspace("warpcode-conf-3-");
    const secret = "sk-abcdef123456";
    const stdout = `${secret}\n${"x".repeat(70_000)}`;
    const shell = fakeShell({ stdout });
    const permission = new ScriptedPermission([]);
    const statusCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-git-1",
      name: "bash",
      input: { command: "git status" },
    };
    const { factory, requests } = queueLlmFactory([
      toolCallScript(statusCall),
      textAnswerScript("msg-after-redact", "收工。"),
    ]);
    const built = await buildRuntime(tmp, {
      llmFactory: factory,
      permission,
      builtins: builtinsWithFakeShell(tmp, factory, shell.shell, permission),
    });
    return {
      built,
      handles: { llmRequests: requests, permission, shellCalls: shell.calls },
    };
  },

  async run(env, { handles }) {
    const { carrier, trace, client } = env;
    await carrier.send({ kind: "sendUserMessage", text: "看下状态" });
    await waitTurnComplete(trace, "turn-1");

    expect(handles.shellCalls).toHaveLength(1);
    expect((handles.permission as ScriptedPermission).calls).toHaveLength(0);

    const messages = await messagesOf(client, "turn-1");
    const secret = "sk-abcdef123456";
    expect(JSON.stringify(messages)).not.toContain(secret);
    const block = toolResultBlocks(messages)[0];
    expect(block.content).toContain("sk-***");
    expect(block.content).toMatch(/输出超过 65536 字节，已截断；原始正文共 \d+ 字节/);
    expect(block.metadata).toMatchObject({ redacted: true, truncated: true });
    expect((block.metadata?.originalBytes as number) ?? 0).toBeGreaterThan(65536);

    expect(trace.payloadOf("toolCallFinished")).toMatchObject({
      toolCallId: "tc-git-1",
      isError: false,
      redacted: true,
      truncated: true,
    });
  },
};

// ───────────────────────── 场景 4：工具脉整体可卸 ─────────────────────────

const scenarioRemovable: ConformanceScenario = {
  name: "场景4 工具脉可卸：纯文本正常、占位 loud fail 后可恢复",

  async build() {
    const tmp = makeTmpWorkspace("warpcode-conf-4-");
    // 比 α3 原场景多挂 observability：conformance 的消息断言统一走 debugQuery。
    const assemblyPath = writeAssembly(tmp, [
      "builtin:core-zang",
      "builtin:base",
      "builtin:observability",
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
    const built = await buildRuntime(tmp, { llmFactory: factory, assemblyPath });
    return { built, handles: { llmRequests: requests, permission: { calls: [] } } };
  },

  async run(env, { handles }) {
    const { carrier, trace, client } = env;

    // 纯文本 turn：无工具脉，消息序退回 user/assistant 两条。
    await carrier.send({ kind: "sendUserMessage", text: "先聊一句" });
    await waitTurnComplete(trace, "turn-1");
    const first = await messagesOf(client, "turn-1");
    expect(first.map((m) => m.role)).toEqual(["user", "assistant"]);
    // 无工具脉人体：协议轨不带 tools 字段（undefined 而非空数组）。
    expect(handles.llmRequests[0].tools).toBeUndefined();
    expect(trace.events).toContainEqual({
      event: "turnComplete",
      payload: { turnId: "turn-1", reason: "normal" },
    });

    // 幽灵工具：α2 占位段 loud fail。HTTP 载体把 {error:{name,message}} 重建成
    // 同名 Error，rejection 文案在两种载体上都命中同一正则——载体中立的关键证据。
    const rejection = carrier.send({ kind: "sendUserMessage", text: "调个不存在的工具" });
    await expect(rejection).rejects.toThrow(/α2 无工具脉/);
    await waitTurnError(trace, "turn-2");
    const errorPayload = trace.events.find((e) => e.event === "turnError")?.payload as {
      turnId: string;
      error: { name: string; message: string };
    };
    expect(errorPayload.turnId).toBe("turn-2");
    // β2 起投影 error 是归一化 JSON 安全形状，两载体拿到的字面量逐字相同。
    expect(errorPayload.error).toEqual({
      name: "Error",
      message: expect.stringMatching(/α2 无工具脉/),
    });

    // 互斥位与中脉其余段体不受失败影响：第三个纯文本 turn 正常收尾。
    await carrier.send({ kind: "sendUserMessage", text: "再聊一句" });
    await waitTurnComplete(trace, "turn-3");
    expect(trace.events).toContainEqual({
      event: "turnComplete",
      payload: { turnId: "turn-3", reason: "normal" },
    });
  },
};

// ───────────────────────── 场景 5：授权挂起 abort ─────────────────────────

const scenarioPermissionAbort: ConformanceScenario = {
  name: "场景5 权限询问挂起时 abortTurn",

  async build() {
    const tmp = makeTmpWorkspace("warpcode-conf-5-");
    // 真实 PermissionGate + 独立投影总线：断言面是网关 pending Map，
    // 与 α3 原场景同构——permissionRequested 发在 gateBus 上，不进 runtime 轨迹。
    const gateBus = new TypedEventBus<ProjectionEvents>();
    const gate = new PermissionGate(gateBus);
    const writeCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-write-1",
      name: "bash",
      input: { command: "touch foo.txt" },
    };
    const { factory, requests } = queueLlmFactory([
      toolCallScript(writeCall),
      textAnswerScript("msg-recover-1", "新 turn 正常。"),
    ]);
    const built = await buildRuntime(tmp, {
      llmFactory: factory,
      permission: gate,
      builtins: makeFakeBuiltins({ root: tmp.dir, llmFactory: factory, permission: gate }),
    });
    return { built, handles: { llmRequests: requests, permission: gate } };
  },

  async run(env, { handles }) {
    const { carrier, trace, client } = env;
    const gate = handles.permission as unknown as PermissionGate;

    const turn = carrier.send({ kind: "sendUserMessage", text: "建个文件" });
    // 轮询等网关里确实挂着一个未决条目（内核侧句柄，非载体观察）。
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const tick = (): void => {
        if (gate.pendingCount === 1) return resolve();
        if (Date.now() > deadline) return reject(new Error("工具授权询问未挂起"));
        setTimeout(tick, 5);
      };
      tick();
    });

    await carrier.send({ kind: "abortTurn" });
    await turn; // 中断收敛为正常 resolve，不是 rejection。
    await waitTurnAborted(trace, "turn-1");

    expect(gate.pendingCount).toBe(0);
    expect(trace.events).toContainEqual({
      event: "turnAborted",
      payload: { turnId: "turn-1" },
    });
    expect(trace.events.some((e) => e.event === "turnError")).toBe(false);
    expect(trace.events.some((e) => e.event === "toolCallFinished")).toBe(false);

    // sessions 里只有 user + 目录，绝不能出现伪装成"用户拒绝"的 tool_result。
    expect(toolResultBlocks(await messagesOf(client, "turn-1"))).toHaveLength(0);

    // waiting_permission 接线：挂起期间进 waiting，终态 aborting，不伪恢复 done。
    const abortIdx = trace.events.findIndex((e) => e.event === "turnAborted");
    const statuses = trace.events
      .slice(0, abortIdx + 1)
      .filter((e) => e.event === "statusChanged")
      .map((e) => (e.payload as { state: string }).state);
    expect(statuses).toContain("waiting_permission");
    expect(statuses[statuses.length - 1]).toBe("aborting");
    expect(statuses).not.toContain("done");

    // 互斥位复位：新 turn 正常完成，网关保持空表。
    await carrier.send({ kind: "sendUserMessage", text: "再聊一句" });
    await waitTurnComplete(trace, "turn-2");
    expect(trace.events).toContainEqual({
      event: "turnComplete",
      payload: { turnId: "turn-2", reason: "normal" },
    });
    expect(gate.pendingCount).toBe(0);
  },
};

// ───────────────────────── 场景 6：DIY file 插件信任 + reload ─────────────────────────

const scenarioDiyPlugin: ConformanceScenario = {
  name: "场景6 DIY echo 工具：信任+reload 后副作用随版本切换",

  async build() {
    const tmp = makeTmpWorkspace("warpcode-conf-6-");
    // 比 α3 原清单多挂 observability（消息断言走 debugQuery），不挂内置工具，
    // 注册表应只能枚举到 DIY 的 echo。
    const assemblyPath = writeAssembly(tmp, [
      "builtin:core-zang",
      "builtin:base",
      "builtin:tool-meridian",
      "builtin:observability",
      "builtin:turn-runner",
      "file:diy-echo",
    ]);
    tmp.writePlugin("diy-echo", diyEchoFiles("v1"));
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
    const built = await buildRuntime(tmp, {
      llmFactory: factory,
      permission,
      assemblyPath,
    });
    return { built, handles: { llmRequests: requests, permission } };
  },

  async run(env, { handles, built }) {
    const { carrier, trace, client } = env;
    const permission = handles.permission as ScriptedPermission;
    // 解构出的 built 已是 BuiltRuntime（BuiltScenario.built），tmp 直接在其上。
    const tmp = built.tmp;

    // 装配期信任真实发生且 allow-always 落盘。
    expect(permission.calls).toHaveLength(1);
    const stored = JSON.parse(tmp.read(".warpcode/plugins/trust.json")) as Record<
      string,
      { artifactHash: string }
    >;
    expect(stored["diy-echo"].artifactHash).toMatch(/^[0-9a-f]{64}$/);

    // 第一个 turn：DIY 工具被枚举、自动放行并真实落盘。
    await carrier.send({ kind: "sendUserMessage", text: "调 echo v1" });
    await waitTurnComplete(trace, "turn-1");
    expect((handles.llmRequests[0].tools ?? []).map((t) => t.name)).toEqual(["echo"]);
    expect(tmp.read("echo-v1.txt")).toBe('{"text":"hello"}');
    const turn1Blocks = toolResultBlocks(await messagesOf(client, "turn-1"));
    expect(turn1Blocks[0].content).toBe('echo:v1:{"text":"hello"}');

    // 改插件本体（字面量进 bundle，hash 必变），mtime 拨未来保证新 outfile 文件名。
    tmp.writePlugin("diy-echo", diyEchoFiles("v2"));
    const entry = tmp.path(".warpcode", "plugins", "diy-echo", "index.ts");
    utimesSync(entry, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    await carrier.send({ kind: "pluginsReload", name: "diy-echo" });

    expect(permission.calls).toHaveLength(2);
    expect(trace.events).toContainEqual(
      expect.objectContaining({
        event: "pluginUnloaded",
        payload: { name: "diy-echo", ref: "file:diy-echo" },
      }),
    );
    expect(trace.events).toContainEqual(
      expect.objectContaining({
        event: "pluginLoaded",
        payload: { name: "diy-echo", ref: "file:diy-echo" },
      }),
    );

    // 第二个 turn：新版本生效，旧标记保留、新标记出现。
    await carrier.send({ kind: "sendUserMessage", text: "调 echo v2" });
    await waitTurnComplete(trace, "turn-2");
    expect(tmp.read("echo-v2.txt")).toBe('{"text":"world"}');
    expect(tmp.read("echo-v1.txt")).toBe('{"text":"hello"}');
    const turn2Blocks = toolResultBlocks(await messagesOf(client, "turn-2"));
    expect(turn2Blocks[0].content).toBe('echo:v2:{"text":"world"}');

    // 装配快照经载体查询：loader 宿主例外 + 五内置 + DIY。
    const assembly = (await client.debugQuery("assembly")) as {
      available: boolean;
      assembly: { plugins: Array<{ name: string }> };
    };
    expect(assembly.available).toBe(true);
    expect(assembly.assembly.plugins.map((p) => p.name)).toEqual([
      "plugin-loader",
      "core-zang",
      "base",
      "tool-meridian",
      "observability",
      "turn-runner",
      "diy-echo",
    ]);
  },
};

/** 全部六个场景，顺序固定（测试报告按序呈现）。 */
export const CONFORMANCE_SCENARIOS: ConformanceScenario[] = [
  scenarioMultiStep,
  scenarioHardDeny,
  scenarioRedaction,
  scenarioRemovable,
  scenarioPermissionAbort,
  scenarioDiyPlugin,
];
