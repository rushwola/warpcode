/**
 * cai（裁）段：α2 直通段。
 *
 * 段体本身不做任何事，它存在的意义是占住拓扑槽位并派生 before:cai / after:cai
 * 两个穴道——未来用户 DIY 的上下文裁剪 wrap 针、todo/记忆 insert 针都挂在这里
 * （roadmap"平台边界决策"：横切能力是 DIY 部件，平台不做功能迁移），
 * 无需改动中脉拓扑。enter/leave 机制事件由内核在段体边界自动发出。
 */
import type { TurnQi } from "../../../contract/qi.js";

export function caiSegment(_qi: TurnQi): void {
  //  intentionally empty：穴道与事件即本槽位在 α2 的全部价值。
}
