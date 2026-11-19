/**
 * v2.1-L1 主循环引擎测试：runBody 的圈数、step-limit、abort、错误透传。
 * 用真实 Kernel + 内存测试经络，引擎本身不该认识任何业务 qi 字段。
 */
import { describe, expect, it, vi } from "vitest";
import {
  createKernel,
  MeridianAbortError,
  type Kernel,
  type Plugin,
  type Qi,
  type SegmentHandler,
} from "../../../src/v2/kernel/index.js";

interface EngineQi extends Qi {
  decision?: { toolCalls: unknown[] };
}

function makeQi(signal: AbortSignal): EngineQi {
  return {
    messages: [],
    turn: { id: "t1", state: "running", abort: signal },
    step: { index: 0 },
    zang: { try: () => undefined } as unknown as Qi["zang"],
  };
}

/** 注册一条单槽经络，段体可注入计数/中断行为。 */
async function mountLoopMeridian(
  kernel: Kernel,
  segment: SegmentHandler,
): Promise<void> {
  const plugin: Plugin = {
    name: "test-loop",
    setup(ctx) {
      ctx.defineMeridian("loop", ["s1"]);
      ctx.segment("loop", "s1", segment);
    },
  };
  await kernel.mount(plugin);
}

describe("v2.1-L1 runBody 主循环引擎", () => {
  it("shouldContinue=false 时跑一圈即 completed，onStep 从 1 起", async () => {
    const kernel = createKernel();
    const segment = vi.fn(async (_qi: Qi) => {});
    await mountLoopMeridian(kernel, segment);
    const ac = new AbortController();
    const qi = makeQi(ac.signal);
    const onStep = vi.fn();

    const outcome = await kernel.runBody(qi, {
      primaryMeridian: "loop",
      maxSteps: 5,
      signal: ac.signal,
      onStep,
      shouldContinue: () => false,
    });

    expect(outcome).toEqual({ status: "completed", steps: 1 });
    expect(segment).toHaveBeenCalledTimes(1);
    // 引擎只调 onStep 钩子，不直接写 qi.step（内核不认识 TurnQi 业务字段）；
    // 把圈数写进 qi 是 turn-runner 适配层 onStep 实现的职责。
    expect(onStep).toHaveBeenCalledWith(qi, 1);
  });

  it("shouldContinue 持续为 true 时跑到 maxSteps 收口为 step-limit，不越界多跑", async () => {
    const kernel = createKernel();
    const segment = vi.fn(async (_qi: Qi) => {});
    await mountLoopMeridian(kernel, segment);
    const ac = new AbortController();

    const outcome = await kernel.runBody(makeQi(ac.signal), {
      primaryMeridian: "loop",
      maxSteps: 3,
      signal: ac.signal,
      shouldContinue: () => true,
    });

    // 第 4 次自增即超限返回，经络只跑 3 遍（与旧 runner 的 run:start 断言等价）。
    expect(outcome).toEqual({ status: "step-limit", steps: 3 });
    expect(segment).toHaveBeenCalledTimes(3);
  });

  it("段体抛 MeridianAbortError 时收口为 aborted 且不上抛", async () => {
    const kernel = createKernel();
    const ac = new AbortController();
    await mountLoopMeridian(kernel, async (_qi: Qi) => {
      ac.abort();
      throw new MeridianAbortError("loop");
    });

    const outcome = await kernel.runBody(makeQi(ac.signal), {
      primaryMeridian: "loop",
      maxSteps: 5,
      signal: ac.signal,
      shouldContinue: () => true,
    });

    expect(outcome.status).toBe("aborted");
  });

  it("signal 已 abort 但段体抛普通错误时，按 signal 兜底归为 aborted", async () => {
    const kernel = createKernel();
    const ac = new AbortController();
    await mountLoopMeridian(kernel, async (_qi: Qi) => {
      throw new Error("段体没做 abort 收敛");
    });
    ac.abort();

    const outcome = await kernel.runBody(makeQi(ac.signal), {
      primaryMeridian: "loop",
      maxSteps: 5,
      signal: ac.signal,
      shouldContinue: () => true,
    });

    expect(outcome.status).toBe("aborted");
  });

  it("非 abort 类错误原样上抛，不伪装成收口", async () => {
    const kernel = createKernel();
    const boom = new Error("经络内部炸了");
    await mountLoopMeridian(kernel, async (_qi: Qi) => {
      throw boom;
    });
    const ac = new AbortController();

    await expect(
      kernel.runBody(makeQi(ac.signal), {
        primaryMeridian: "loop",
        maxSteps: 5,
        signal: ac.signal,
        shouldContinue: () => false,
      }),
    ).rejects.toBe(boom);
  });

  it("引擎不读业务字段：续圈完全由 shouldContinue 回调决定", async () => {
    const kernel = createKernel();
    await mountLoopMeridian(kernel, async (_qi: Qi) => {});
    const ac = new AbortController();
    const qi = makeQi(ac.signal);
    // 前两圈要求继续，第三圈收口；模拟旧 decision 判定由适配层换算。
    let calls = 0;
    const shouldContinue = vi.fn(() => {
      calls += 1;
      return calls < 3;
    });

    const outcome = await kernel.runBody(qi, {
      primaryMeridian: "loop",
      maxSteps: 10,
      signal: ac.signal,
      shouldContinue,
    });

    expect(outcome).toEqual({ status: "completed", steps: 3 });
    expect(shouldContinue).toHaveBeenCalledTimes(3);
  });

  it("缺省安全：shouldContinue 回 undefined（元神未写 hasNext）时按 false 一圈收口", async () => {
    const kernel = createKernel();
    const segment = vi.fn(async (_qi: Qi) => {});
    await mountLoopMeridian(kernel, segment);
    const ac = new AbortController();

    const outcome = await kernel.runBody(makeQi(ac.signal), {
      primaryMeridian: "loop",
      maxSteps: 5,
      signal: ac.signal,
      // 模拟 turn-runner 适配层的 `qi.spirit?.hasNext === true`：
      // spirit 缺失时回调得到 undefined，引擎必须按收口而非继续处理。
      shouldContinue: () => undefined as unknown as boolean,
    });

    expect(outcome).toEqual({ status: "completed", steps: 1 });
    expect(segment).toHaveBeenCalledTimes(1);
  });
});
