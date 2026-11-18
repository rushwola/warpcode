// subagent-recursion：DIY dogfood 部件（非内置、不进 DEFAULT_ASSEMBLY_REFS）。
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
    throw new Error(`depth 必须是 1..${MAX_DEPTH} 的整数，收到：${String(raw)}`);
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
                id: `subagent-${execCtx.turnId}`,
                role: "user",
                content: [{ type: "text", text: task }],
              },
            ],
            turn: {
              id: `sub-${execCtx.turnId}`,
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
            content: `subagent 完成：递归 ${depth} 层，子气最终消息数 ${subQi.messages.length}`,
          };
        },
      }),
    );
  },
};

export default plugin;
