/**
 * Carrier：传输中立的入口载体契约。
 *
 * α2 的 InProcessCarrier 直接持有 runtime 对象，send 即函数直调、零序列化；
 * β3 新增 HttpWsCarrier 时（指令走 HTTP POST、事件走下行 WS），同一份
 * RuntimeCommand/ProjectionEvents 类型做序列化，本阶段的 scenario 用例将来
 * 原样指向新 carrier 跑符合性测试。
 */
import type { Disposer } from "../kernel/index.js";
import type { ProjectionEvents } from "./events.js";
import type { RuntimeCommand } from "./commands.js";

export interface Carrier {
  /** 投递一条指令；路由失败/turn 互斥拒绝以 reject 表达。 */
  send(command: RuntimeCommand): Promise<void>;
  /** 订阅投影事件；返回幂等 Disposer，入口卸载时调用。 */
  on<K extends keyof ProjectionEvents>(
    event: K,
    handler: (payload: ProjectionEvents[K]) => void,
  ): Disposer;
}
