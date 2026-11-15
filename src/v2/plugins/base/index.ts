/**
 * base 插件：用内核原语装配出第一条能跑通 turn 的人体中脉。
 *
 * 本文件是"六段硬编码"唯一允许出现的地方——defineMeridian 的槽位数组在整个
 * 代码库只此一处字面量（验收红线）。base 自身不挂任何业务针：14 个穴道
 * （首尾 before:meridian/after:meridian + 六槽 × before/after）随 defineMeridian
 * 自动派生，用户插件即刻可在这些点上扎针，这就是 α2 DIY 闭环的挂载面。
 */
import type { Plugin, SegmentHandler } from "../../kernel/index.js";
import type { TurnQi } from "../../contract/qi.js";
import { caiSegment } from "./segments/cai.js";
import { fuSegment } from "./segments/fu.js";
import { heSegment } from "./segments/he.js";
import { mouSegment } from "./segments/mou.js";
import { ruSegment } from "./segments/ru.js";
import { xingSegment } from "./segments/xing.js";

/** 中脉名固定为 "central"：α1 同名递归判定、turnRunner 驱动都按此名寻址。 */
export const CENTRAL_MERIDIAN = "central";

/**
 * 中脉六槽拓扑（入 ru / 裁 cai / 谋 mou / 行 xing / 复 fu / 合 he）。
 * 顺序即洋葱链上的执行序；as const 锁定字面量，defineMeridian 时再展开为 string[]。
 */
export const CENTRAL_SLOTS = ["ru", "cai", "mou", "xing", "fu", "he"] as const;

export function createBasePlugin(): Plugin {
  return {
    name: "base",
    setup(ctx) {
      // 红线：六槽拓扑在整个代码库只此一处声明，重复声明同名经络内核会直接抛错。
      ctx.defineMeridian(CENTRAL_MERIDIAN, [...CENTRAL_SLOTS]);

      // 段体收窄在 TurnQi（业务气），内核段槽只认泛型 Qi；驱动保证造气形状，
      // 类型收窄集中在这一个绑定助手内完成，段体文件保持全具体类型、无断言噪声。
      const bind = (slot: (typeof CENTRAL_SLOTS)[number], impl: (qi: TurnQi) => unknown) =>
        ctx.segment(CENTRAL_MERIDIAN, slot, impl as SegmentHandler);

      bind("ru", ruSegment);
      bind("cai", caiSegment);
      bind("mou", mouSegment);
      bind("xing", xingSegment);
      bind("fu", fuSegment);
      bind("he", heSegment);
    },
  };
}
