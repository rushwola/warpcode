/**
 * he（合）段：一轮神气相合的收尾结算。
 *
 * α2 只做 usage 投影。刻意不碰 qi.turn.state——turn 状态机的唯一维护者是
 * turnRunner 驱动（stage §8），段体只做收尾，不做循环、不做"是否再来一轮"
 * 的判断，防止状态机出现两个真相源。after:he 是 β2 观控/审计针的预留观察点。
 */
import type { ProjectionBus } from "../../../contract/events.js";
import type { TurnQi } from "../../../contract/qi.js";

export function heSegment(qi: TurnQi): void {
  // 部分 provider/本地模型不回 usage：没有就不投影，而不是发明零值统计。
  if (qi.lastUsage) {
    const projection = qi.zang.projection as ProjectionBus;
    projection.emit("usage", { usage: qi.lastUsage });
  }
}
