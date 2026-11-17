/**
 * waiting_permission 状态迁移的唯一收口（β2，关闭 α3 挂账）。
 *
 * 背景：TurnState 联合类型从 α1 就含 "waiting_permission"，但全系统一直没有发射点。
 * 询问发生在工具脉权限针（本插件），而 turn-runner 的 finish() 只拥有终态
 *（done/error/aborting）。分工因此切成两层：
 * - 终态迁移归 turn-runner（状态机唯一收口者，注释见 turn-runner/index.ts）；
 * - waiting_permission ↔ running 的**往返中间态**归本文件，权限针里只允许出现
 *   这两个函数调用，不许随手散写 projection.emit。
 *
 * projection 不经工厂参数注入（那会波及工具脉的 8 个构造点），而是运行期经
 * qi.zang.projection 取——turn-runner 每个 turn 预热 projection 脏腑，针执行时
 * 它必然已构造；cast 模式与 turn-runner/index.ts 取同一脏腑完全同型。
 */
import type { ProjectionBus } from "../../../contract/events.js";
import type { ToolTurnQi } from "../types.js";

/** 从 turn 装配快照取投影总线；集中 cast，针内不重复 as。 */
function projectionOf(qi: ToolTurnQi): ProjectionBus {
  return qi.zang.projection as ProjectionBus;
}

/**
 * 进入授权挂起：先写气视图状态再投影，保证同步代码读到的 qi.turn.state
 * 与事件流顺序一致（订阅者收到事件时状态已经落定）。
 */
export function enterWaitingPermission(qi: ToolTurnQi): void {
  qi.turn.state = "waiting_permission";
  projectionOf(qi).emit("statusChanged", { state: "waiting_permission" });
}

/**
 * 询问收口回 running：允许、拒绝、超时三条路径都经这里回去。
 * 注意 abort 路径**不调本函数**——中断时直接抛 MeridianAbortError，
 * 由 turn-runner 收口为 aborting，状态序列是 running → waiting → aborting，
 * 绝不允许出现 waiting → running → aborting 的伪恢复。
 */
export function leaveWaitingPermission(qi: ToolTurnQi): void {
  qi.turn.state = "running";
  projectionOf(qi).emit("statusChanged", { state: "running" });
}
