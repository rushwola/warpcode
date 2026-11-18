// context-trim：DIY dogfood 部件（非内置、不进 DEFAULT_ASSEMBLY_REFS）。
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
