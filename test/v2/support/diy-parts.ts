/**
 * M-1 DIY dogfood 部件的测试夹具（仿 conformance harness 的 diyEchoFiles 模式）。
 *
 * 纪律：测试不直接 import 也不 fs 读 examples/diy 源，而是把部件内容做成字符串
 * 工厂，经 TmpWorkspace.writePlugin 落盘走真实 esbuild → 信任 → mount 单轨，
 * 保证测的是"文件插件"全链路而非内存对象。examples/diy 是人读的规范源，
 * diy-parts-sync.test.ts 用字节相等断言锁两份内容不漂移。
 */

/** 上下文裁剪针部件（examples/diy/context-trim 的夹具副本）。 */
export function diyContextTrimFiles(): Record<string, string> {
  return {
    "plugin.json":
      JSON.stringify(
        {
          name: "context-trim",
          version: "0.0.1",
          entry: "index.ts",
          description:
            "DIY dogfood 部件：before:mou wrap 针，超阈值裁剪早期历史，验证横切拓扑可改写 qi.messages",
        },
        null,
        2,
      ) + "\n",
    "index.ts": CONTEXT_TRIM_INDEX,
  };
}

/** 子 agent 递归部件（examples/diy/subagent-recursion 的夹具副本）。 */
export function diySubagentFiles(): Record<string, string> {
  return {
    "plugin.json":
      JSON.stringify(
        {
          name: "subagent-recursion",
          version: "0.0.1",
          entry: "index.ts",
          description:
            "DIY dogfood 部件：自定义 recurse 中脉段内同名自递归，压测经络递归深度上限",
        },
        null,
        2,
      ) + "\n",
    "index.ts": SUBAGENT_INDEX,
  };
}

/** 与 examples/diy/context-trim/index.ts 字节一致；改动任一侧都须同步另一侧。 */
const CONTEXT_TRIM_INDEX = `// context-trim：DIY dogfood 部件（非内置、不进 DEFAULT_ASSEMBLY_REFS）。
//
// 压测目的：验证 wrap 针能在模型调用前改写 qi.messages（横切拓扑），
// 行为 oracle 是 v1 src/working-memory/trimmer.ts 的 trimOldMessages：
// system 消息永远保留、历史整体裁剪不拆推理链。v2 最小实现按消息条数而非
// API round 裁剪——部件要证明的是"wrap 改写气且不断流"的机制，不是复刻 v1 预算。
//
// 纪律：对 warpcode/kernel-types 只允许 type-only 导入；M1 类型桶落地后给
// trimNeedle 补 NeedlePrimitive 标注，现在先以普通对象 + 判别字面量占位。
import type { Plugin } from "warpcode/kernel-types";

/** 消息条数超过该阈值才触发裁剪；低于阈值原样放行。 */
const TRIM_THRESHOLD = 12;
/** 触发裁剪后，除 system 外保留的最近消息条数。 */
const KEEP_RECENT = 6;

/**
 * 命名原语（β4 清单接线素材，规格 §6.1）。
 * 纯字面量对象、零运行时内核依赖；素材面板按 __warpcodePrimitive 鸭子识别。
 */
export const trimNeedle = {
  __warpcodePrimitive: "needle" as const,
  title: "上下文裁剪针",
  kind: "wrap" as const,
  suggest: { meridian: "central", point: "before:mou" },
  // 与 default Plugin 内注册的是同一个 handler，清单接线与代码接线同源。
  handler: async (qi: { messages: Array<{ role: string }> }, next: () => Promise<void>) => {
    trimMessages(qi.messages);
    await next();
  },
};

/** 就地裁剪：保留全部 system 消息 + 最近 KEEP_RECENT 条，整体替换数组内容。 */
function trimMessages(messages: Array<{ role: string }>): void {
  if (messages.length <= TRIM_THRESHOLD) return;
  const system = messages.filter((m) => m.role === "system");
  const recent = messages.slice(-KEEP_RECENT);
  const kept = [...system, ...recent];
  // 原地改长度再回填，保持数组引用不变（Qi.messages 是可变通道，规格已核实）。
  messages.length = 0;
  messages.push(...kept);
}

const plugin: Plugin = {
  name: "context-trim",
  setup(ctx) {
    // before:mou = 模型调用之前。wrap 改完气必须照常 next()，否则 turn 断流。
    ctx.on(
      "central",
      "before:mou",
      { kind: "wrap" },
      async (qi, next) => {
        trimMessages(qi.messages as Array<{ role: string }>);
        await next();
      },
    );
  },
};

export default plugin;
`;

/** 与 examples/diy/subagent-recursion/index.ts 字节一致；改动任一侧都须同步另一侧。 */
const SUBAGENT_INDEX = `// subagent-recursion：DIY dogfood 部件（非内置、不进 DEFAULT_ASSEMBLY_REFS）。
//
// 压测目的：验证文件插件能在经络段处理函数内同名自递归，走通内核的
// MERIDIAN_RECURSION 记账并被 MAX_RECURSION_DEPTH 兜底。它不真的派生子进程/
// 子 LLM——门票要排的是"经络递归在 DIY 部件里可用"。
//
// 关键机制：递归必须是"外层帧仍在栈上时再次同名进入"。顺序 await 一串
// runMeridian 会被 leaveDepth 逐次还原计数，压不到递归分支；因此本部件定义
// 一条 recurse 中脉，其 step 段在 budget 未耗尽时于段内再次 runMeridian 同名自调用，
// 每次嵌套进入都让 MERIDIAN_RECURSION +1。
import type { Plugin, Qi } from "warpcode/kernel-types";

/** 同名递归安全层数（内核在 recursion=5 即第 5 次嵌套重入时抛 NestingDepthError）。 */
const MAX_DEPTH = 4;
const DEFAULT_DEPTH = 2;
const RECURSE_MERIDIAN = "recurse";

/** 测试与工具共用的子气形状：budget 驱动段内自递归次数。 */
interface RecurseQi extends Qi {
  recursionBudget?: number;
}

interface SubagentInput {
  task: string;
  depth?: number;
}

function normalizeDepth(raw: unknown): number {
  const depth = typeof raw === "number" ? raw : DEFAULT_DEPTH;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH) {
    throw new Error(\`depth 必须是 1..\${MAX_DEPTH} 的整数，收到：\${String(raw)}\`);
  }
  return depth;
}

const plugin: Plugin = {
  name: "subagent-recursion",
  setup(ctx) {
    // 自定义中脉 + 单槽位；step 段是递归的载体。
    ctx.defineMeridian(RECURSE_MERIDIAN, ["step"]);
    ctx.segment(RECURSE_MERIDIAN, "step", async (qi) => {
      const q = qi as RecurseQi;
      if ((q.recursionBudget ?? 0) > 0) {
        q.recursionBudget -= 1;
        // 外层帧未退出就同名再入：这才是 MERIDIAN_RECURSION 的真实累积路径。
        await ctx.runMeridian(RECURSE_MERIDIAN, qi);
      }
    });

    ctx.service(
      "tool:subagent",
      () => ({
        name: "subagent",
        description: "DIY 递归压测工具：在子气上驱动 recurse 中脉同名自递归",
        inputSchema: {
          type: "object",
          properties: {
            task: { type: "string" },
            depth: { type: "integer", minimum: 1, maximum: MAX_DEPTH },
          },
          required: ["task"],
          additionalProperties: false,
        },
        readOnly: true,
        classify: () => "read_only",
        async execute(execCtx, input: SubagentInput) {
          const task = input?.task;
          if (typeof task !== "string" || task.trim() === "") {
            throw new Error("subagent 需要非空 task");
          }
          const depth = normalizeDepth(input?.depth);

          // 独立子气：消息隔离（不碰父 qi.messages），abort 透传，budget 驱动递归层数。
          const subQi = {
            messages: [
              {
                id: \`subagent-\${execCtx.turnId}\`,
                role: "user",
                content: [{ type: "text", text: task }],
              },
            ],
            turn: {
              id: \`sub-\${execCtx.turnId}\`,
              state: "running",
              // 父 turn 取消时子递归同步取消（v1 信号透传纪律）。
              abort: execCtx.signal,
            },
            step: { index: 0 },
            zang: execCtx.zang,
            recursionBudget: depth,
          } as unknown as RecurseQi;

          await ctx.runMeridian(RECURSE_MERIDIAN, subQi);

          return {
            content: \`subagent 完成：递归 \${depth} 层，子气最终消息数 \${subQi.messages.length}\`,
          };
        },
      }),
    );
  },
};

export default plugin;
`;
