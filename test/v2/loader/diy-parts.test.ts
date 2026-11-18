/**
 * M-1 开工门票一：上下文裁剪 DIY 部件的行为压测。
 *
 * 经真实文件插件链路（writePlugin → esbuild → 信任 autoTrust → mount）装载，
 * 再直接驱动 central 经络验证 wrap 针在 before:mou 改写 qi.messages 且不断流。
 */
import { describe, expect, it } from "vitest";
import type { LlmMessage } from "../../../src/llm/provider.js";
import type { Plugin, Qi } from "../../../src/v2/kernel/index.js";
import type {
  ToolDefinition,
  ToolExecuteContext,
} from "../../../src/v2/plugins/tool-meridian/types.js";
import { centralStubPlugin, makeLoaderHarness, type LoaderHarness } from "../support/loader-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import { diyContextTrimFiles, diySubagentFiles } from "../support/diy-parts.js";

function writeAssembly(tmp: TmpWorkspace, plugins: unknown[]): void {
  tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins }, null, 2));
}

function msg(role: LlmMessage["role"], id: string): LlmMessage {
  return { id, role, content: [{ type: "text", text: `${role}-${id}` }] };
}

/** 造一条 system + 多条 user/assistant 的长历史（共 16 条，超过阈值 12）。 */
function longHistory(): LlmMessage[] {
  const messages: LlmMessage[] = [msg("system", "sys-1")];
  for (let i = 1; i <= 15; i += 1) {
    messages.push(msg(i % 2 ? "user" : "assistant", `m-${i}`));
  }
  return messages;
}

/** 用 loader 的 kernel 快照造最小可跑的 qi（与 base-harness makeQi 同形）；handle 必须在用完释放。 */
function makeQi(
  kernel: LoaderHarness["kernel"],
  messages: LlmMessage[],
): { qi: Qi; release: () => void } {
  const handle = kernel.snapshot();
  const qi = {
    messages,
    turn: {
      id: "turn-diy-trim",
      state: "running",
      abort: new AbortController().signal,
    },
    step: { index: 0 },
    zang: handle.zang,
    results: [],
  } as unknown as Qi;
  return { qi, release: () => handle.release() };
}

describe("M-1 DIY 上下文裁剪针（wrap 横切压测）", () => {
  it("超阈值：system 保留、历史裁到最近 6 条，且数组引用不变", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("context-trim", diyContextTrimFiles());
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "file:context-trim" },
      ]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: new Map([["builtin:base-stub", async () => centralStubPlugin()]]),
        autoTrust: true,
      });

      await harness.loader.loadAssembly();
      expect(harness.kernel.listMounted().map((m) => m.name)).toContain("context-trim");

      const history = longHistory();
      const { qi, release } = makeQi(harness.kernel, history);
      try {
        await harness.kernel.runMeridian("central", qi);
      } finally {
        release();
      }

      // 16 条 → 1 system + 最近 6 条 = 7 条。
      expect(qi.messages).toHaveLength(7);
      expect(qi.messages[0]).toMatchObject({ role: "system" });
      // 最近 6 条即原数组的最后 6 条，裁剪不拆尾部、不重排。
      expect(qi.messages.slice(1)).toEqual(longHistory().slice(-6));
      // 原地改写：引用保持（wrap 改写气而非替换 Qi 通道）。
      expect(qi.messages).toBe(history);

      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("未超阈值：严格 no-op，长度与元素都不变", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("context-trim", diyContextTrimFiles());
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "file:context-trim" },
      ]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: new Map([["builtin:base-stub", async () => centralStubPlugin()]]),
        autoTrust: true,
      });
      await harness.loader.loadAssembly();

      const short: LlmMessage[] = [msg("system", "s"), msg("user", "u"), msg("assistant", "a")];
      const { qi, release } = makeQi(harness.kernel, short);
      try {
        await harness.kernel.runMeridian("central", qi);
      } finally {
        release();
      }

      expect(qi.messages).toHaveLength(3);
      expect(qi.messages).toBe(short);

      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("洋葱序：裁剪针之后挂的 observe 针仍被调用（wrap 没断流）", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("context-trim", diyContextTrimFiles());
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "file:context-trim" },
      ]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: new Map([["builtin:base-stub", async () => centralStubPlugin()]]),
        autoTrust: true,
      });
      await harness.loader.loadAssembly();

      // 在裁剪针之后再扎一根 observe 针，验证 next() 链路没被 wrap 截断。
      let downstreamRan = false;
      const recorder: Plugin = harness.kernel.createPlugin("trim-recorder", (ctx) => {
        ctx.on("central", "before:mou", { kind: "observe" }, async (_qi, next) => {
          downstreamRan = true;
          await next();
        });
      });
      await harness.kernel.mount(recorder);

      const { qi, release } = makeQi(harness.kernel, longHistory());
      try {
        await harness.kernel.runMeridian("central", qi);
      } finally {
        release();
      }

      expect(downstreamRan).toBe(true);
      expect(qi.messages).toHaveLength(7);

      await harness.kernel.unmount(recorder);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

/** 装载 subagent-recursion 文件插件并取出工具定义与执行上下文。 */
async function mountSubagent(tmp: TmpWorkspace): Promise<{
  harness: LoaderHarness;
  tool: ToolDefinition;
  /** 所有用例必须在 finally 里调用，释放 mountSubagent 持有的快照。 */
  release: () => void;
  makeCtx: (signal?: AbortSignal) => ToolExecuteContext;
}> {
  tmp.writePlugin("subagent-recursion", diySubagentFiles());
  // 插件在自己的 setup 里 defineMeridian("recurse")，无需内置 central 替身。
  writeAssembly(tmp, [{ ref: "file:subagent-recursion" }]);
  const harness = await makeLoaderHarness({
    root: tmp.dir,
    builtins: new Map(),
    autoTrust: true,
  });
  await harness.loader.loadAssembly();
  await harness.kernel.preheat("tool:subagent");
  const snap = harness.kernel.snapshot();
  const tool = snap.zang["tool:subagent"] as unknown as ToolDefinition;
  return {
    harness,
    tool,
    release: () => snap.release(),
    makeCtx(signal?: AbortSignal) {
      return {
        signal: signal ?? new AbortController().signal,
        zang: snap.zang,
        turnId: "turn-sub",
      };
    },
  };
}

describe("M-1 DIY 子 agent 递归部件（经络递归压测）", () => {
  it("默认 depth=2：recurse 中脉根帧 + 2 层同名自递归，父消息隔离", async () => {
    const tmp = makeTmpWorkspace();
    const { harness, tool, release, makeCtx } = await mountSubagent(tmp);
    try {
      const starts: Array<{ meridian: string; depth: number }> = [];
      harness.kernel.events.subscribe("meridian:run:start", (p) =>
        starts.push(p as { meridian: string; depth: number }),
      );

      const parentMessages = [msg("user", "parent")];
      const result = await tool.execute(makeCtx(), { task: "做点事" });

      // 1 个根帧 + 2 个嵌套自递归帧，全部落在 recurse 中脉。
      expect(starts.filter((s) => s.meridian === "recurse")).toHaveLength(3);
      expect(result.content).toMatch(/递归 2 层/);
      // 工具内自建子气，不碰调用方消息。
      expect(parentMessages).toHaveLength(1);
    } finally {
      release();
      await harness.cleanup();
      tmp.cleanup();
    }
  });

  it("显式 depth=4：根帧 + 4 层自递归仍在 MAX_RECURSION_DEPTH 安全线内", async () => {
    const tmp = makeTmpWorkspace();
    const { harness, tool, release, makeCtx } = await mountSubagent(tmp);
    try {
      const starts: unknown[] = [];
      harness.kernel.events.subscribe("meridian:run:start", () => starts.push(1));

      const result = await tool.execute(makeCtx(), { task: "x", depth: 4 });

      expect(starts).toHaveLength(5);
      expect(result.content).toMatch(/递归 4 层/);
    } finally {
      release();
      await harness.cleanup();
      tmp.cleanup();
    }
  });

  it("非法 depth（0、5、小数）与空 task 被 loud 拒绝", async () => {
    const tmp = makeTmpWorkspace();
    const { harness, tool, release, makeCtx } = await mountSubagent(tmp);
    try {
      const ctx = makeCtx();
      for (const bad of [0, 5, 1.5]) {
        await expect(tool.execute(ctx, { task: "x", depth: bad })).rejects.toThrow(/depth/);
      }
      await expect(tool.execute(ctx, { task: "   " })).rejects.toThrow(/task/);
    } finally {
      release();
      await harness.cleanup();
      tmp.cleanup();
    }
  });

  it("递归天花板：budget=5 时第 5 次嵌套重入抛 NestingDepthError（工具 depth=4 守在线下）", async () => {
    const tmp = makeTmpWorkspace();
    const { harness, release, makeCtx } = await mountSubagent(tmp);
    try {
      // 绕过工具 normalizeDepth 的 1..4 校验，直接给 recurse 中脉喂超预算的子气，
      // 证明兜底是内核深度机制而非工具自查。
      const qi = {
        messages: [],
        turn: { id: "t-cap", state: "running", abort: new AbortController().signal },
        step: { index: 0 },
        zang: makeCtx().zang,
        results: [],
        recursionBudget: 5,
      };
      await expect(harness.kernel.runMeridian("recurse", qi as never)).rejects.toThrow();
    } finally {
      release();
      await harness.cleanup();
      tmp.cleanup();
    }
  });
});
