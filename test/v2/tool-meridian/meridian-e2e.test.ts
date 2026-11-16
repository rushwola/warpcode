/**
 * 工具脉端到端：真实内核 + base 中脉 + tool-meridian + 假工具插件 + 队列假 llm，
 * 驱动一个两轮 step 的完整 turn（工具调用 → tool_result 折回 → 最终文本回答）。
 *
 * 验证点：
 * - 嵌套拓扑 central(depth 1) → tool(depth 2)，不触发 NestingDepthError；
 * - ru 续跑幂等：两轮只封一条 user 消息；
 * - fu 折回：每个 tool_call id 在 messages 里都有配对 tool_result，且顺序合法；
 * - 工具脉卸载后 α2 xing 占位段自动复出，"tools" 脏腑同步消失；
 * - 第三级异名经络被嵌套上限顶格拒绝（MAX_MERIDIAN_DEPTH=2）。
 */
import { describe, expect, it, vi } from "vitest";
import type {
  LlmMessage,
  LlmStreamEvent,
  LlmToolCallContent,
  LlmToolDefinition,
} from "../../../src/llm/provider.js";
import { Kernel } from "../../../src/v2/kernel/index.js";
import type { LlmZang } from "../../../src/v2/plugins/core-zang/llm.js";
import { createSessionsZang } from "../../../src/v2/plugins/core-zang/sessions.js";
import { createBasePlugin } from "../../../src/v2/plugins/base/index.js";
import { createToolMeridianPlugin } from "../../../src/v2/plugins/tool-meridian/index.js";
import type {
  ToolDefinition,
  ToolExecuteContext,
} from "../../../src/v2/plugins/tool-meridian/types.js";
import type { ProjectionEvents } from "../../../src/v2/contract/events.js";
import type { TurnQi } from "../../../src/v2/contract/qi.js";
import { makeKernelHarness, construct } from "../support/kernel-harness.js";
import { createFakeLlm, textScript } from "../support/fake-llm.js";
import { ScriptedPermission } from "../support/loader-harness.js";

/** 按调用轮次吐不同脚本的假 llm：复刻驱动 while 循环里的多轮推理。 */
function queueLlm(scripts: LlmStreamEvent[][]): LlmZang & {
  /** 每轮请求透传的协议轨 tools，供双轨一致性断言。 */
  toolsSeen: Array<LlmToolDefinition[] | undefined>;
} {
  let round = 0;
  const toolsSeen: Array<LlmToolDefinition[] | undefined> = [];
  return {
    toolsSeen,
    async *streamChat(messages, opts) {
      const script = scripts[Math.min(round, scripts.length - 1)];
      toolsSeen.push(opts?.tools);
      round += 1;
      // messages 快照消费一次即可，保留 for-await 形态对齐真实 provider。
      void messages;
      for (const event of script) yield event;
    },
    contextWindowSize: () => 128_000,
  };
}

function echoTool(): { tool: ToolDefinition; execute: ReturnType<typeof vi.fn> } {
  const execute = vi.fn(async (_ctx: ToolExecuteContext, input: unknown) => ({
    content: `echo:${JSON.stringify(input)}`,
  }));
  const tool: ToolDefinition = {
    name: "echo",
    description: "回显输入的测试工具",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    readOnly: true,
    execute,
  };
  return { tool, execute };
}

describe("v2 工具脉 端到端编排", () => {
  it("两轮 step turn：工具调用→折回→最终回答，消息配对合法且 ru 不重复封 user", async () => {
    const { kernel, projection, host } = await makeKernelHarness();
    try {
      const sessions = construct(createSessionsZang());
      await kernel.mount(
        kernel.createPlugin("test-services", (ctx) => {
          ctx.service("sessions", () => sessions);
        }),
      );
      await kernel.mount(createBasePlugin());
      const toolMeridian = createToolMeridianPlugin({ kernel, permission: new ScriptedPermission() });
      await kernel.mount(toolMeridian);

      const { tool, execute } = echoTool();
      await kernel.mount(
        kernel.createPlugin("test-tool-echo", (ctx) => {
          ctx.service("tool:echo", () => tool);
        }),
      );

      // —— 脚本：第一轮模型请求工具，第二轮给纯文本总结。 ——
      const toolCall: LlmToolCallContent = {
        type: "tool_call",
        id: "tc-1",
        name: "echo",
        input: { text: "hello" },
      };
      const assistantWithTool: LlmMessage = {
        id: "msg-1",
        role: "assistant",
        content: [toolCall],
      };
      const finalAnswer: LlmMessage = {
        id: "msg-2",
        role: "assistant",
        content: [{ type: "text", text: '工具说 echo:{"text":"hello"}' }],
      };
      const llm = queueLlm([
        [
          { type: "tool_call_done", toolCall },
          { type: "message_done", message: assistantWithTool },
        ],
        textScript({ message: finalAnswer }),
      ]);
      await kernel.mount(
        kernel.createPlugin("test-llm", (ctx) => {
          ctx.service("llm", () => llm);
        }),
      );

      await kernel.preheat("projection", "sessions", "llm", "tools");
      const handle = kernel.snapshot();
      const ac = new AbortController();
      const qi: TurnQi = {
        messages: [],
        turn: { id: "turn-e2e-1", state: "running", abort: ac.signal },
        step: { index: 0 },
        zang: handle.zang,
        userText: "调一下 echo",
        results: [],
      };

      const runStarts: Array<{ meridian: string; depth: number }> = [];
      kernel.events.subscribe("meridian:run:start", (p) => runStarts.push(p));
      const started: ProjectionEvents["toolCallStarted"][] = [];
      const finished: ProjectionEvents["toolCallFinished"][] = [];
      projection.subscribe("toolCallStarted", (p) => started.push(p));
      projection.subscribe("toolCallFinished", (p) => finished.push(p));

      try {
        // 复刻 turn-runner 的 while 循环（M6b 后由生产驱动接管）。
        for (let step = 0; step < 5; step += 1) {
          qi.step.index += 1;
          await kernel.runMeridian("central", qi);
          if (!qi.decision?.toolCalls.length) break;
        }
      } finally {
        handle.release();
      }

      // —— 嵌套深度：central=1、tool=2，两轮 central 各跑一次工具脉。 ——
      expect(runStarts).toEqual([
        { meridian: "central", depth: 1 },
        { meridian: "tool", depth: 2 },
        { meridian: "central", depth: 1 },
      ]);

      // —— 工具确实被调用，入参即模型生成的 input，signal 透传。 ——
      expect(execute).toHaveBeenCalledTimes(1);
      const [execCtx, execInput] = execute.mock.calls[0];
      expect(execInput).toEqual({ text: "hello" });
      expect(execCtx.signal).toBe(ac.signal);
      expect(execCtx.turnId).toBe("turn-e2e-1");

      // —— 消息序列：user / catalog(system) / assistant(tool_call) /
      // user(tool_result) / assistant(text)。ru 槽在 cai 之前，目录针挂 before:cai，
      // 故用户消息始终排在目录消息之前（拓扑决定，不是注册序）。 ——
      const roles = qi.messages.map((m) => m.role);
      expect(roles).toEqual(["user", "system", "assistant", "user", "assistant"]);
      // 红线 6：sessions 桶与气上消息同构，replay 看到的就是模型看到的。
      expect(sessions.getMessages("turn-e2e-1")).toEqual(qi.messages);

      // 目录针 marker 幂等：两轮 step 只注入一次，id 内容寻址为 tool-catalog:<turnId>。
      const catalogMessages = qi.messages.filter((m) => m.id === "tool-catalog:turn-e2e-1");
      expect(catalogMessages).toHaveLength(1);
      expect((catalogMessages[0].content[0] as { text: string }).text).toContain(
        "<available_tools>",
      );

      // 双轨一致性：消息轨目录 JSON 与协议轨（每轮请求的 tools 字段）逐字段相等。
      // 目录消息只注入一次，但 mou 每轮都从同一注册表投影 schema，故两轮 toolsSeen 相同。
      const catalogText = (catalogMessages[0].content[0] as { text: string }).text;
      const catalogJson = JSON.parse(
        catalogText.match(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/)![1],
      ) as LlmToolDefinition[];
      expect(llm.toolsSeen).toHaveLength(2);
      expect(llm.toolsSeen[0]).toEqual(catalogJson);
      expect(llm.toolsSeen[1]).toEqual(catalogJson);

      // 每个 tool_call id 必须有且仅有一个同 id 的 tool_result 块。
      const callIds = qi.messages
        .flatMap((m) => m.content)
        .filter((b) => b.type === "tool_call")
        .map((b) => (b as LlmToolCallContent).id);
      const resultIds = qi.messages
        .flatMap((m) => m.content)
        .filter((b) => b.type === "tool_result")
        .map((b) => (b as { toolCallId: string }).toolCallId);
      expect(callIds).toEqual(["tc-1"]);
      expect(resultIds).toEqual(["tc-1"]);
      // 折回块是 role=user 单消息多块形状（对齐 v1 run-agent）；目录消息占去 [0]，折回在 [3]。
      const foldback = qi.messages[3];
      expect(foldback.role).toBe("user");
      expect(foldback.content).toHaveLength(1);
      expect(foldback.content[0]).toMatchObject({
        type: "tool_result",
        toolCallId: "tc-1",
        content: 'echo:{"text":"hello"}',
      });

      // —— 投影事件配对，Finished 带正文字节数。 ——
      expect(started).toEqual([{ toolCallId: "tc-1", name: "echo" }]);
      expect(finished).toEqual([
        expect.objectContaining({ toolCallId: "tc-1", name: "echo", isError: false }),
      ]);
      expect(finished[0].outputBytes).toBeGreaterThan(0);

      // fu 折回后 results 已清空，最终 step 不重复回灌。
      expect(qi.results).toEqual([]);
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });

  it("卸载工具脉：tools 脏腑消失、xing 占位段复出，tool_calls 重新 loud fail", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      const sessions = construct(createSessionsZang());
      await kernel.mount(
        kernel.createPlugin("test-services", (ctx) => {
          ctx.service("sessions", () => sessions);
        }),
      );
      await kernel.mount(createBasePlugin());
      const toolMeridian = createToolMeridianPlugin({ kernel, permission: new ScriptedPermission() });
      await kernel.mount(toolMeridian);
      expect(kernel.serviceKeys()).toContain("tools");

      await kernel.unmount(toolMeridian);

      // 服务注册表与经络表同时回退：工具脉带来的全部资源由 EffectScope 逆序撤销。
      expect(kernel.serviceKeys()).not.toContain("tools");

      // α2 占位段复出：假 llm 回 tool_calls，中脉重新 loud fail。
      const toolCall: LlmToolCallContent = {
        type: "tool_call",
        id: "tc-x",
        name: "echo",
        input: {},
      };
      const fake = createFakeLlm([
        { type: "tool_call_done", toolCall },
        { type: "message_done", message: { role: "assistant", content: [toolCall] } },
      ]);
      await kernel.mount(
        kernel.createPlugin("test-llm", (ctx) => {
          ctx.service("llm", () => fake.zang);
        }),
      );
      await kernel.preheat("projection", "sessions", "llm");
      const handle = kernel.snapshot();
      const qi: TurnQi = {
        messages: [],
        turn: { id: "turn-x", state: "running", abort: new AbortController().signal },
        step: { index: 1 },
        zang: handle.zang,
        userText: "再调一次",
        results: [],
      };
      try {
        await expect(kernel.runMeridian("central", qi)).rejects.toThrow(/α2 无工具脉/);
      } finally {
        handle.release();
      }
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });

  it("嵌套顶格：工具内尝试进入第三级异名经络时被 depth=2 上限拒绝", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      const sessions = construct(createSessionsZang());
      await kernel.mount(
        kernel.createPlugin("test-services", (ctx) => {
          ctx.service("sessions", () => sessions);
        }),
      );
      await kernel.mount(createBasePlugin());
      await kernel.mount(createToolMeridianPlugin({ kernel, permission: new ScriptedPermission() }));

      // 流动中的 qi 由驱动持有；工具经闭包盒子拿到同一个 qi 实例（深度符号都在它上面）。
      const qiBox: { current?: TurnQi } = {};
      const nestedTool: ToolDefinition = {
        name: "nested",
        description: "试图突破嵌套深度的工具",
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
        execute: async () => {
          // 此刻真实调用栈是 central(1) → tool(2) 的 guardedExecute；
          // 再进一条异名经络要求 depth=3，enterDepth 应抛 NestingDepthError。
          await kernel.runMeridian("inner", qiBox.current as TurnQi);
          return { content: "unreachable" };
        },
      };
      await kernel.mount(
        kernel.createPlugin("test-inner-meridian", (ctx) => {
          ctx.defineMeridian("inner", ["noop"]);
          ctx.segment("inner", "noop", () => {});
          ctx.service("tool:nested", () => nestedTool);
        }),
      );

      const toolCall: LlmToolCallContent = {
        type: "tool_call",
        id: "tc-n",
        name: "nested",
        input: {},
      };
      const fake = createFakeLlm([
        { type: "tool_call_done", toolCall },
        { type: "message_done", message: { role: "assistant", content: [toolCall] } },
      ]);
      await kernel.mount(
        kernel.createPlugin("test-llm", (ctx) => {
          ctx.service("llm", () => fake.zang);
        }),
      );

      await kernel.preheat("projection", "sessions", "llm", "tools");
      const handle = kernel.snapshot();
      const qi: TurnQi = {
        messages: [],
        turn: { id: "turn-n", state: "running", abort: new AbortController().signal },
        step: { index: 1 },
        zang: handle.zang,
        userText: "试试嵌套",
        results: [],
      };
      qiBox.current = qi;

      try {
        await kernel.runMeridian("central", qi);
        // 异常被 guardedExecute 归一化为 error outcome，fu 已折回并清空 qi.results，
        // 故从折回消息里的 tool_result 块断言（而不是读已清空的 results）。
        const foldback = qi.messages.find(
          (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result"),
        );
        expect(foldback).toBeDefined();
        const block = foldback!.content[0] as Extract<
          LlmMessage["content"][number],
          { type: "tool_result" }
        >;
        expect(block.isError).toBe(true);
        expect(block.content).toMatch(/嵌套/);
      } finally {
        handle.release();
      }
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });
});
