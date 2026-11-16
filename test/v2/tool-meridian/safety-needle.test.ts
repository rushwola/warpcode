/**
 * 安全针单测：after:guardedExecute 上的 wrap 针（spec §8.1）。
 *
 * 不跑完整内核：针处理器只依赖 qi（ToolTurnQi）与 qi.zang.projection。
 * 关键时序证明方式——next() 直接接生产 recordSegment：若加工发生在 record 之后，
 * qi.results 与 toolCallFinished 事件里就会是未脱敏/未截断的旧值，测试必然变红。
 * 经络挂载点（穴道名/kind）由本文件末尾的装配测试固化。
 */
import { describe, expect, it, vi } from "vitest";
import { TypedEventBus } from "../../../src/v2/kernel/index.js";
import type {
  ProjectionBus,
  ProjectionEvents,
} from "../../../src/v2/contract/events.js";
import type { ToolOutcome } from "../../../src/v2/contract/qi.js";
import { createSafetyNeedle } from "../../../src/v2/plugins/tool-meridian/needles/safety.js";
import { recordSegment } from "../../../src/v2/plugins/tool-meridian/segments/record.js";
import type { ToolTurnQi } from "../../../src/v2/plugins/tool-meridian/types.js";
import { createBasePlugin } from "../../../src/v2/plugins/base/index.js";
import { createToolMeridianPlugin } from "../../../src/v2/plugins/tool-meridian/index.js";
import { ScriptedPermission } from "../support/loader-harness.js";
import { factoryC, makeKernelHarness } from "../support/kernel-harness.js";

function makeQi(bus: ProjectionBus, outcome?: ToolOutcome): ToolTurnQi {
  const zang = factoryC({ projection: bus }).zang;
  return {
    messages: [],
    turn: {
      id: "turn-s",
      state: "running",
      abort: new AbortController().signal,
    },
    step: { index: 1 },
    zang,
    results: [],
    toolExecution: {
      call: { type: "tool_call", id: "tc-1", name: "bash", input: {} },
      ...(outcome ? { outcome } : {}),
    },
  } as unknown as ToolTurnQi;
}

/**
 * 跑一次安全针，next 接生产 record 段：针加工 → record 收口 → 投影 Finished。
 * 返回探针供断言"折回的内容就是加工后的内容"这一时序不变量。
 */
async function runWithRecord(
  qi: ToolTurnQi,
  opts: { maxBytes?: number } = {},
): Promise<{
  nextCount: number;
  finished: ProjectionEvents["toolCallFinished"][];
}> {
  const bus = qi.zang.projection as ProjectionBus;
  const finished: ProjectionEvents["toolCallFinished"][] = [];
  bus.subscribe("toolCallFinished", (p) => finished.push(p));

  const next = vi.fn(async () => {
    recordSegment(qi);
  });
  const handler = createSafetyNeedle(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {});
  await handler(qi, next);
  return { nextCount: next.mock.calls.length, finished };
}

describe("v2 工具脉 安全 wrap 针", () => {
  it("无 outcome 时直通放行，不替代 record 段的 loud fail", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeQi(bus);
    const next = vi.fn(async () => {});

    await createSafetyNeedle()(qi, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(qi.toolExecution.outcome).toBeUndefined();
  });

  it("干净短文本：正文原样折回，不带 redacted/truncated 标志", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeQi(bus, {
      toolCallId: "tc-1",
      name: "echo",
      content: "一切正常",
    });

    const r = await runWithRecord(qi);

    expect(qi.toolExecution.outcome?.content).toBe("一切正常");
    expect(qi.toolExecution.outcome?.metadata).toEqual({});
    expect(qi.results?.[0].content).toBe("一切正常");
    expect(r.finished).toEqual([
      expect.objectContaining({ redacted: false, truncated: false }),
    ]);
  });

  it("脱敏命中：密钥打码后才进 results 与 Finished 事件（加工先于 record 收口）", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const secret = "sk-abcdef123456";
    const qi = makeQi(bus, {
      toolCallId: "tc-1",
      name: "bash",
      content: `token leaked: ${secret}`,
      metadata: { risk: "workspace_write" },
    });

    const r = await runWithRecord(qi);

    const outcome = qi.toolExecution.outcome;
    expect(outcome?.content).not.toContain(secret);
    expect(outcome?.content).toContain("sk-***");
    // 既有 metadata（risk）保留，redacted 标志叠加。
    expect(outcome?.metadata).toMatchObject({ risk: "workspace_write", redacted: true });
    // 时序证明：record 折回的就是打码后的同一正文，Finished 标志同步为 true。
    expect(qi.results?.[0].content).toBe(outcome?.content);
    expect(r.finished[0]).toMatchObject({ redacted: true, truncated: false });
  });

  it("截断：超 maxBytes 只留头段，省略标记带原始字节数，truncated 标志进 metadata/事件", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const content = "a".repeat(100);
    const qi = makeQi(bus, {
      toolCallId: "tc-1",
      name: "bash",
      content,
    });

    const r = await runWithRecord(qi, { maxBytes: 16 });

    const outcome = qi.toolExecution.outcome;
    expect(outcome?.content.startsWith("a".repeat(16))).toBe(true);
    expect(outcome?.content).toContain("已截断");
    expect(outcome?.content).toContain("原始正文共 100 字节");
    expect(outcome?.metadata).toMatchObject({ truncated: true, originalBytes: 100 });
    expect(r.finished[0]).toMatchObject({ truncated: true });
    // 折回规模显著小于原始长度，outputBytes 是截断后的新长度。
    expect(r.finished[0].outputBytes).toBeLessThan(100);
    expect(qi.results?.[0].content).toBe(outcome?.content);
  });

  it("多字节边界：按字节截断不在头段留下 U+FFFD 残片伪影", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    // 每个中文 3 字节，10 字 30 字节；上限 10 字节会切到第 4 个字中间。
    const qi = makeQi(bus, {
      toolCallId: "tc-1",
      name: "read_file",
      content: "中文截断测试一二三八九",
    });

    await runWithRecord(qi, { maxBytes: 10 });

    const head = qi.toolExecution.outcome?.content.split("\n...[")[0] ?? "";
    expect(head).not.toContain("�");
    expect(Buffer.byteLength(head, "utf8")).toBeLessThanOrEqual(10);
  });

  it("脱敏与截断同时发生：先打码再截断，保留头段不含明文密钥", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeQi(bus, {
      toolCallId: "tc-1",
      name: "bash",
      content: `key sk-abcdef123456 ${"x".repeat(120)}`,
    });

    await runWithRecord(qi, { maxBytes: 32 });

    const outcome = qi.toolExecution.outcome;
    expect(outcome?.metadata).toMatchObject({ redacted: true, truncated: true });
    expect(outcome?.content).not.toContain("sk-abcdef123456");
    expect(outcome?.content).toContain("已截断");
  });

  it("非字符串正文：转 isError outcome 并记 non_string_content，仍然放行 next", async () => {
    const bus = new TypedEventBus<ProjectionEvents>();
    const qi = makeQi(bus, {
      toolCallId: "tc-1",
      name: "broken",
      // 契约要求 string；故意绕过类型模拟破坏 ToolResult 形状的 DIY 工具。
      content: 42 as unknown as string,
    });
    const next = vi.fn(async () => {});

    await createSafetyNeedle()(qi, next);

    expect(next).toHaveBeenCalledTimes(1);
    const outcome = qi.toolExecution.outcome;
    expect(outcome?.isError).toBe(true);
    expect(outcome?.metadata?.reason).toBe("non_string_content");
    expect(outcome?.content).toMatch(/非字符串正文/);
  });

  it("装配：针挂在 tool 脉 after:guardedExecute 穴道，kind=wrap，属主 tool-meridian", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      const added: unknown[] = [];
      kernel.events.subscribe("meridian:needle:added", (p) => added.push(p));
      await kernel.mount(createBasePlugin());
      await kernel.mount(
        createToolMeridianPlugin({ kernel, permission: new ScriptedPermission() }),
      );

      expect(added).toContainEqual({
        meridian: "tool",
        point: "after:guardedExecute",
        kind: "wrap",
        plugin: "tool-meridian",
      });
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });
});
