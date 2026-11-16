/**
 * 工具脉三槽段体单测：claim 认领/未知工具收口、guardedExecute 输入检查与异常归一化、
 * record 入 results 与投影配对、abort 透传、默认风险分级。
 *
 * 不跑完整内核：段体只依赖 qi.zang 上的 tools/projection，用 factoryC 造最小 locator，
 * 失败路径可以精确构造，端到端编排留给 meridian-e2e.test.ts。
 */
import { describe, expect, it, vi } from "vitest";
import type { LlmToolCallContent } from "../../../src/llm/provider.js";
import { TypedEventBus, MeridianAbortError } from "../../../src/v2/kernel/index.js";
import type {
  ProjectionBus,
  ProjectionEvents,
} from "../../../src/v2/contract/events.js";
import type { ToolOutcome } from "../../../src/v2/contract/qi.js";
import { claimSegment } from "../../../src/v2/plugins/tool-meridian/segments/claim.js";
import { guardedExecuteSegment } from "../../../src/v2/plugins/tool-meridian/segments/guarded-execute.js";
import { recordSegment } from "../../../src/v2/plugins/tool-meridian/segments/record.js";
import type {
  ToolDefinition,
  ToolRegistryZang,
  ToolTurnQi,
} from "../../../src/v2/plugins/tool-meridian/types.js";
import { factoryC } from "../support/kernel-harness.js";

function toolCall(over: Partial<LlmToolCallContent> = {}): LlmToolCallContent {
  return { type: "tool_call", id: "tc-1", name: "echo", input: { text: "hi" }, ...over };
}

function makeTool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "echo",
    description: "echo fake",
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
    execute: vi.fn(async (_ctx, input) => ({ content: `echo:${JSON.stringify(input)}` })),
    ...over,
  };
}

/** 造一个绑定假 registry + 真实投影总线的工具脉气。 */
function makeQi(
  registry: Pick<ToolRegistryZang, "get">,
  call: LlmToolCallContent,
  projection?: ProjectionBus,
): ToolTurnQi {
  const bus = projection ?? new TypedEventBus<ProjectionEvents>();
  const zang = factoryC({ tools: registry, projection: bus }).zang;
  return {
    messages: [],
    turn: { id: "turn-t", state: "running", abort: new AbortController().signal },
    step: { index: 1 },
    zang,
    results: [],
    toolExecution: { call },
  } as unknown as ToolTurnQi;
}

function staticRegistry(get: (name: string) => Promise<ToolDefinition | undefined>): ToolRegistryZang {
  return { get, list: async () => [], schemas: async () => [] };
}

describe("v2 工具脉 claim 段", () => {
  it("认领到工具：写入 state.tool，投影 toolCallStarted", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const started: Array<{ toolCallId: string; name: string }> = [];
    bus.subscribe("toolCallStarted", (p) => started.push(p));
    const tool = makeTool();
    const qi = makeQi(staticRegistry(async () => tool), toolCall(), bus);

    await claimSegment(qi);

    expect(qi.toolExecution.tool).toBe(tool);
    expect(qi.toolExecution.outcome).toBeUndefined();
    expect(started).toEqual([{ toolCallId: "tc-1", name: "echo" }]);
  });

  it("未知工具：不抛错，直接写 Unknown tool error outcome 且仍发 Started 事件", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const started: unknown[] = [];
    bus.subscribe("toolCallStarted", () => started.push(1));
    const qi = makeQi(staticRegistry(async () => undefined), toolCall({ name: "ghost" }), bus);

    await expect(claimSegment(qi)).resolves.toBeUndefined();
    expect(qi.toolExecution.tool).toBeUndefined();
    expect(qi.toolExecution.outcome).toMatchObject({
      toolCallId: "tc-1",
      name: "ghost",
      isError: true,
      metadata: { reason: "unknown_tool" },
    });
    expect(qi.toolExecution.outcome?.content).toBe("Unknown tool: ghost");
    expect(started).toHaveLength(1);
  });
});

describe("v2 工具脉 guardedExecute 段", () => {
  it("已有 outcome（claim 收口的未知工具）时 no-op，不调用 execute", async () => {
    const execute = vi.fn(async () => ({ content: "never" }));
    const tool = makeTool({ execute });
    const qi = makeQi(staticRegistry(async () => tool), toolCall());
    qi.toolExecution.outcome = {
      toolCallId: "tc-1",
      name: "echo",
      content: "Unknown tool: echo",
      isError: true,
    };

    await guardedExecuteSegment(qi);
    expect(execute).not.toHaveBeenCalled();
  });

  it("非对象入参（数组/null/原始值）归一化为 error outcome，不调用 execute", async () => {
    const execute = vi.fn(async () => ({ content: "never" }));
    const tool = makeTool({ execute });

    for (const bad of [[], null, "string", 42]) {
      const qi = makeQi(staticRegistry(async () => tool), toolCall({ input: bad }));
      qi.toolExecution.tool = tool; // 模拟 claim 已认领
      await guardedExecuteSegment(qi);
      expect(qi.toolExecution.outcome?.isError).toBe(true);
      expect(qi.toolExecution.outcome?.content).toMatch(/Invalid input/);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("正常执行：outcome 正文来自工具返回，risk 写入 metadata", async () => {
    const tool = makeTool({ classify: () => "workspace_write" });
    const qi = makeQi(staticRegistry(async () => tool), toolCall());
    qi.toolExecution.tool = tool;

    await guardedExecuteSegment(qi);

    expect(qi.toolExecution.outcome).toMatchObject({
      toolCallId: "tc-1",
      name: "echo",
      content: 'echo:{"text":"hi"}',
    });
    expect(qi.toolExecution.risk).toBe("workspace_write");
    expect(qi.toolExecution.outcome?.metadata).toMatchObject({ risk: "workspace_write" });
  });

  it("默认风险分级：只读工具 read_only；非只读无 classify 保守落 workspace_write", async () => {
    const readonly = makeTool({ readOnly: true });
    const qi1 = makeQi(staticRegistry(async () => readonly), toolCall());
    qi1.toolExecution.tool = readonly;
    await guardedExecuteSegment(qi1);
    expect(qi1.toolExecution.risk).toBe("read_only");

    const writable = makeTool({ name: "echo", readOnly: false, classify: undefined });
    const qi2 = makeQi(staticRegistry(async () => writable), toolCall());
    qi2.toolExecution.tool = writable;
    await guardedExecuteSegment(qi2);
    expect(qi2.toolExecution.risk).toBe("workspace_write");
  });

  it("execute 抛普通异常：归一化为 error outcome，turn 不中断", async () => {
    const tool = makeTool({
      execute: async () => {
        throw new Error("磁盘满了");
      },
    });
    const qi = makeQi(staticRegistry(async () => tool), toolCall());
    qi.toolExecution.tool = tool;

    await expect(guardedExecuteSegment(qi)).resolves.toBeUndefined();
    expect(qi.toolExecution.outcome?.isError).toBe(true);
    expect(qi.toolExecution.outcome?.content).toContain("工具执行失败：磁盘满了");
    expect(qi.toolExecution.outcome?.metadata).toMatchObject({ reason: "execute_exception" });
  });

  it("信号已 abort：抛 MeridianAbortError 而非伪装成工具失败", async () => {
    const ac = new AbortController();
    ac.abort();
    const tool = makeTool({
      execute: async () => {
        throw new Error("应该被中断语义覆盖");
      },
    });
    const zang = factoryC({ tools: staticRegistry(async () => tool), projection: new TypedEventBus<ProjectionEvents>() }).zang;
    const qi = {
      messages: [],
      turn: { id: "turn-t", state: "aborting", abort: ac.signal },
      step: { index: 1 },
      zang,
      results: [],
      toolExecution: { call: toolCall(), tool },
    } as unknown as ToolTurnQi;

    await expect(guardedExecuteSegment(qi)).rejects.toBeInstanceOf(MeridianAbortError);
    expect(qi.toolExecution.outcome).toBeUndefined();
  });

  it("缺 tool 又缺 outcome：loud fail 暴露装配错误", async () => {
    const qi = makeQi(staticRegistry(async () => undefined), toolCall());
    await expect(guardedExecuteSegment(qi)).rejects.toThrow(/claim 段未产出/);
  });
});

describe("v2 工具脉 record 段", () => {
  it("outcome 入 qi.results 并投影 toolCallFinished（Started/Finished 字段配对）", () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const finished: ProjectionEvents["toolCallFinished"][] = [];
    bus.subscribe("toolCallFinished", (p) => finished.push(p));
    const outcome: ToolOutcome = {
      toolCallId: "tc-9",
      name: "echo",
      content: "x".repeat(10),
      isError: false,
      metadata: { redacted: true },
    };
    const qi = makeQi(staticRegistry(async () => undefined), toolCall({ id: "tc-9" }), bus);
    qi.toolExecution.outcome = outcome;

    recordSegment(qi);

    expect(qi.results).toEqual([outcome]);
    expect(finished).toEqual([
      {
        toolCallId: "tc-9",
        name: "echo",
        isError: false,
        outputBytes: 10,
        redacted: true,
        truncated: false,
      },
    ]);
  });

  it("缺 outcome 时 loud fail，不产生半成品 results", () => {
    const qi = makeQi(staticRegistry(async () => undefined), toolCall());
    expect(() => recordSegment(qi)).toThrow(/record 段缺少 outcome/);
    expect(qi.results).toEqual([]);
  });
});
