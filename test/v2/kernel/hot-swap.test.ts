/**
 * M4：经络嵌套深度 + abort 穿透（纯函数层，不依赖 Kernel）。
 * M5：Kernel 端到端在飞热替换——服务替换/段体替换/turn 句柄稳定/flight 计数/端到端 abort。
 */
import { describe, expect, it, vi } from "vitest";
import { Kernel } from "../../../src/v2/kernel/kernel.js";
import {
  MeridianRegistry,
  compose,
  enterDepth,
  leaveDepth,
  MAX_MERIDIAN_DEPTH,
  MAX_RECURSION_DEPTH,
} from "../../../src/v2/kernel/meridian.js";
import {
  MERIDIAN_DEPTH,
  MERIDIAN_RECURSION,
  ROOT_MERIDIAN,
} from "../../../src/v2/kernel/types.js";
import type { KernelLogger, Qi } from "../../../src/v2/kernel/types.js";
import {
  MeridianAbortError,
  NestingDepthError,
} from "../../../src/v2/kernel/errors.js";

const silentLogger: KernelLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function makeRegistry() {
  return new MeridianRegistry({ emit: vi.fn(), logger: silentLogger });
}

function makeQi(abort?: AbortSignal): Qi {
  const controller = new AbortController();
  return {
    messages: [],
    turn: { id: "t1", state: "running", abort: abort ?? controller.signal },
    step: { index: 0 },
    zang: { try: () => undefined } as unknown as Qi["zang"],
  };
}

const noopHooks = { onEnter: () => {}, onLeave: () => {} };

/** 测试用最小 runMeridian 替身：复刻 Kernel 的深度记账 + compose 调用骨架。 */
async function runNested(
  registry: MeridianRegistry,
  name: string,
  qi: Qi,
): Promise<void> {
  enterDepth(qi, name);
  try {
    // 必须 await：leaveDepth 要在整条链完成（含 abort/报错）后才对称还原。
    await compose(name, registry.capture(name).steps, noopHooks)(qi);
  } finally {
    leaveDepth(qi, name);
  }
}

describe("v2 经络嵌套深度", () => {
  it("两级嵌套通过（中脉 depth=1 → 脉 depth=2），离开后深度还原", async () => {
    const central = makeRegistry();
    const mai = makeRegistry();
    const depths: number[] = [];
    mai.define("mai", ["s"], "p1");
    mai.segment("mai", "s", (qi) => void depths.push(qi[MERIDIAN_DEPTH]!), "p1");
    central.define("central", ["s"], "p1");
    central.segment("central", "s", (qi) => {
      depths.push(qi[MERIDIAN_DEPTH]!);
      return runNested(mai, "mai", qi);
    }, "p1");

    const qi = makeQi();
    await runNested(central, "central", qi);
    expect(depths).toEqual([1, 2]);
    expect(qi[MERIDIAN_DEPTH]).toBe(0);
    expect(qi[ROOT_MERIDIAN]).toBe("central");
  });

  it("第三级嵌套抛 NestingDepthError(nesting)", async () => {
    expect(MAX_MERIDIAN_DEPTH).toBe(2);
    const level1 = makeRegistry();
    const level2 = makeRegistry();
    const level3 = makeRegistry();
    level3.define("l3", ["s"], "p1");
    level3.segment("l3", "s", () => {}, "p1");
    level2.define("l2", ["s"], "p1");
    level2.segment("l2", "s", (qi) => runNested(level3, "l3", qi), "p1");
    level1.define("l1", ["s"], "p1");
    level1.segment("l1", "s", (qi) => runNested(level2, "l2", qi), "p1");

    const qi = makeQi();
    await expect(runNested(level1, "l1", qi)).rejects.toBeInstanceOf(NestingDepthError);
    await expect(runNested(level1, "l1", qi)).rejects.toThrow(/嵌套超过最大深度/);
  });

  it("同名中脉递归：4 次内通过，第 5 次抛 NestingDepthError(recursion)，深度帧可还原", async () => {
    expect(MAX_RECURSION_DEPTH).toBe(4);
    const central = makeRegistry();
    central.define("central", ["s"], "p1");
    // 用 messages 长度当递归计数器：进入段体时若未满 4 层就再开一条同名中脉。
    central.segment("central", "s", async (qi) => {
      const level = qi.messages.length;
      qi.messages.push(level + 1);
      if (level < 4) {
        await runNested(central, "central", qi);
      }
    }, "p1");

    const qiOk = makeQi();
    await runNested(central, "central", qiOk);
    expect(qiOk[MERIDIAN_RECURSION]).toBe(0); // 全部帧退出后递归计数归零
    expect(qiOk[MERIDIAN_DEPTH]).toBe(0);

    // 改成递归 5 层：第 5 次同名进入时计数器超过上限。
    const greedy = makeRegistry();
    greedy.define("central", ["s"], "p1");
    greedy.segment("central", "s", async (qi) => {
      qi.messages.push(1);
      await runNested(greedy, "central", qi); // 无终止条件，靠深度上限拦截
    }, "p1");
    await expect(runNested(greedy, "central", makeQi())).rejects.toThrow(
      /递归超过最大次数/,
    );
  });
});

describe("v2 abort 穿透", () => {
  it("进入前已 abort：链不执行，抛 MeridianAbortError", async () => {
    const registry = makeRegistry();
    registry.define("m1", ["s1"], "p1");
    const segment = vi.fn();
    registry.segment("m1", "s1", segment, "p1");
    const controller = new AbortController();
    controller.abort();
    await expect(
      compose("m1", registry.capture("m1").steps, noopHooks)(makeQi(controller.signal)),
    ).rejects.toBeInstanceOf(MeridianAbortError);
    expect(segment).not.toHaveBeenCalled();
  });

  it("段体结束后、下一 handler 边界检出 abort：链停止且针的 try/finally 清理执行", async () => {
    const registry = makeRegistry();
    const cleanup: string[] = [];
    registry.define("m1", ["s1", "s2"], "p1");
    registry.segment("m1", "s1", () => {}, "p1");
    const seg2 = vi.fn();
    registry.segment("m1", "s2", seg2, "p1");
    // s1 之后、s2 之前 abort：用 after:s1 针触发 abort，它自己不短路。
    registry.on("m1", "after:s1", "observe", async (_qi, next) => {
      controller.abort();
      await next(); // 进入下一边界时引擎检出信号
    }, "p1");
    // 最外层针的 finally 必须被执行（洋葱链错误传播保证）。
    registry.on("m1", "before:meridian", "observe", async (_qi, next) => {
      try {
        await next();
      } finally {
        cleanup.push("outer-finally");
      }
    }, "p1");

    const controller = new AbortController();
    await expect(
      compose("m1", registry.capture("m1").steps, noopHooks)(makeQi(controller.signal)),
    ).rejects.toBeInstanceOf(MeridianAbortError);
    expect(seg2).not.toHaveBeenCalled();
    expect(cleanup).toEqual(["outer-finally"]);
  });

  it("short-circuit 与 abort 互不干扰：主动短路不产生 abort 错误", async () => {
    const registry = makeRegistry();
    registry.define("m1", ["s1", "s2"], "p1");
    const seg1 = vi.fn();
    const seg2 = vi.fn();
    registry.segment("m1", "s1", seg1, "p1");
    registry.segment("m1", "s2", seg2, "p1");
    registry.on("m1", "after:s1", "short-circuit", () => {
      // 不调 next，正常短路，不碰 abort 信号。
    }, "p1");

    await compose("m1", registry.capture("m1").steps, noopHooks)(makeQi());
    expect(seg1).toHaveBeenCalledTimes(1);
    expect(seg2).not.toHaveBeenCalled();
  });
});

/**
 * M5 组的闸门：段体在固定 await 点挂起，测试在挂起窗口里做替换，
 * 比直接 setTimeout 更确定——进入/放行两个时刻都由用例自己掌握，不猜时序。
 */
function gate(): {
  entered: Promise<void>;
  blocking: Promise<void>;
  markEntered: () => void;
  pass: () => void;
} {
  let markEntered!: () => void;
  let pass!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const blocking = new Promise<void>((resolve) => {
    pass = resolve;
  });
  return { entered, blocking, markEntered, pass };
}

describe("v2 Kernel 在飞热替换（M5）", () => {
  it("在飞期间替换服务：本次 run 用旧实例跑完，flightCount 正常起落，旧实例延迟 dispose，新 run 见新版本", async () => {
    const kernel = new Kernel();
    const disposeV1 = vi.fn();
    const g = gate();

    // 属主取插件名：两个同名插件对象模拟"同一插件重装"，register 据此走同属主替换语义。
    const core = kernel.createPlugin("core", (ctx) => {
      ctx.service("svc", () => ({ tag: "v1" }), { dispose: disposeV1 });
      ctx.defineMeridian("m1", ["s1"]);
      ctx.segment("m1", "s1", async (qi) => {
        // 同步读取发生在替换之前；替换后段体只用手头的旧实例局部引用，不再触发表查找。
        const svc = qi.zang.svc as { tag: string };
        qi.messages.push(svc.tag);
        g.markEntered();
        await g.blocking;
      });
    });
    await kernel.mount(core);
    await kernel.preheat("svc");

    const qi = makeQi();
    const run = kernel.runMeridian("m1", qi);
    await g.entered;
    expect(kernel.flightCount).toBe(1);

    const replacement = kernel.createPlugin("core", (ctx) => {
      ctx.service("svc", () => ({ tag: "v2" }));
    });
    await kernel.mount(replacement);
    // 在飞 flight 仍 retain 旧 record：dispose 必须挂起。
    expect(disposeV1).not.toHaveBeenCalled();

    g.pass();
    await run;
    expect(qi.messages).toEqual(["v1"]);
    expect(kernel.flightCount).toBe(0);
    // flight 释放 → 旧 record 的 release resolver 被唤醒，dispose 才真正发生。
    await vi.waitFor(() => expect(disposeV1).toHaveBeenCalledTimes(1));

    // 新 flight 抓新快照：预热构造 v2 后读到新版本。
    await kernel.preheat("svc");
    const qi2 = makeQi();
    await kernel.runMeridian("m1", qi2);
    expect(qi2.messages).toEqual(["v2"]);
  });

  it("turn 句柄跨 run 稳定：替换后绑定句柄的 run 仍见旧实例，release 后新 run 才见新版本", async () => {
    const kernel = new Kernel();
    const disposeV1 = vi.fn();
    const core = kernel.createPlugin("core", (ctx) => {
      ctx.service("svc", () => ({ tag: "v1" }), { dispose: disposeV1 });
      ctx.defineMeridian("m1", ["s1"]);
      ctx.segment("m1", "s1", (qi) => {
        qi.messages.push((qi.zang.svc as { tag: string }).tag);
      });
    });
    await kernel.mount(core);
    await kernel.preheat("svc");

    // 句柄把 locator 绑定到取句柄那一刻的快照；qi.zang 换成它，runMeridian 即复用该快照。
    const handle = kernel.snapshot();
    const qiA = makeQi();
    qiA.zang = handle.zang;
    await kernel.runMeridian("m1", qiA);
    expect(qiA.messages).toEqual(["v1"]);

    await kernel.mount(
      kernel.createPlugin("core", (ctx) => {
        ctx.service("svc", () => ({ tag: "v2" }));
      }),
    );
    expect(disposeV1).not.toHaveBeenCalled();

    // 替换后旧 record 处于 replacing，但实例被句柄 retain：locator 读旧实例不报错（turn 安全承诺）。
    const qiB = makeQi();
    qiB.zang = handle.zang;
    await kernel.runMeridian("m1", qiB);
    expect(qiB.messages).toEqual(["v1"]);

    handle.release();
    await vi.waitFor(() => expect(disposeV1).toHaveBeenCalledTimes(1));

    // 句柄释放后，新快照只含 v2 record；预热后新 run 见新版本。
    await kernel.preheat("svc");
    const qiC = makeQi();
    await kernel.runMeridian("m1", qiC);
    expect(qiC.messages).toEqual(["v2"]);
  });

  it("在飞期间替换段体：在飞 run 用启动时快照的旧链跑完，之后的 run 用新段体", async () => {
    const kernel = new Kernel();
    const g = gate();
    const topology = kernel.createPlugin("topo", (ctx) => {
      ctx.defineMeridian("m1", ["s1"]);
      ctx.segment("m1", "s1", async (qi) => {
        qi.messages.push("old");
        g.markEntered();
        await g.blocking;
      });
    });
    await kernel.mount(topology);

    const qi1 = makeQi();
    const run = kernel.runMeridian("m1", qi1);
    await g.entered;

    // 链在 run 启动时已扁平快照化，活表上的替换触达不到在飞 ChainStep[]。
    const swapper = kernel.createPlugin("swapper", (ctx) => {
      ctx.replaceSegment("m1", "s1", (qi) => void qi.messages.push("new"));
    });
    await kernel.mount(swapper);

    g.pass();
    await run;
    expect(qi1.messages).toEqual(["old"]);

    const qi2 = makeQi();
    await kernel.runMeridian("m1", qi2);
    expect(qi2.messages).toEqual(["new"]);
  });

  it("Kernel 端到端 abort：拒绝 MeridianAbortError、flightCount 复位、洋葱外层 finally 执行、run:end 标 aborted", async () => {
    const kernel = new Kernel();
    const controller = new AbortController();
    const cleanup: string[] = [];
    const g = gate();
    const plugin = kernel.createPlugin("p1", (ctx) => {
      ctx.defineMeridian("m1", ["s1", "s2"]);
      ctx.on("m1", "before:meridian", { kind: "wrap" }, async (_qi, next) => {
        try {
          await next();
        } finally {
          // 错误沿洋葱链折回：abort 也必须保证外层针的清理逻辑执行。
          cleanup.push("outer-finally");
        }
      });
      ctx.segment("m1", "s1", async (qi) => {
        g.markEntered();
        await g.blocking;
      });
      ctx.segment("m1", "s2", () => {
        throw new Error("s2 不应被执行");
      });
    });
    await kernel.mount(plugin);

    const ends: Array<{ aborted: boolean }> = [];
    kernel.events.subscribe("meridian:run:end", (p) => ends.push(p));

    const run = kernel.runMeridian("m1", makeQi(controller.signal));
    await g.entered;
    // s1 挂起期间 abort；放行后引擎在进入 s2 前的边界检出信号。
    controller.abort();
    g.pass();

    await expect(run).rejects.toBeInstanceOf(MeridianAbortError);
    expect(kernel.flightCount).toBe(0);
    expect(cleanup).toEqual(["outer-finally"]);
    expect(ends).toHaveLength(1);
    expect(ends[0].aborted).toBe(true);
  });
});
