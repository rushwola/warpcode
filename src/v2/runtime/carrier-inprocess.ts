/**
 * Carrier 的进程内实现：方法调用即函数调用，零序列化、零传输。
 *
 * 自身无路由逻辑——dispatcher 由组合根（index.ts）装配后注入，本类只做
 * "指令进函数、事件走总线"的转发。β2 出 HttpWsCarrier 时，同一份 RuntimeCommand
 * 判别联合与 ProjectionEvents 事件表就是序列化契约，scenario 测试可原样指向新载体。
 */
import type { Disposer } from "../kernel/index.js";
import type { Carrier } from "../contract/carrier.js";
import type { ProjectionBus, ProjectionEvents } from "../contract/events.js";
import type { RuntimeCommand } from "../contract/commands.js";

/** 指令分发函数类型：组合根闭包，持有 kernel/loader/gate 的路由表。 */
export type CommandDispatcher = (command: RuntimeCommand) => Promise<void>;

export class InProcessCarrier implements Carrier {
  constructor(
    private readonly dispatch: CommandDispatcher,
    private readonly bus: ProjectionBus,
  ) {}

  send(command: RuntimeCommand): Promise<void> {
    // turn 互斥拒绝、未装载等错误以 rejection 透传给调用方，carrier 不吞不转。
    return this.dispatch(command);
  }

  on<K extends keyof ProjectionEvents>(
    event: K,
    handler: (payload: ProjectionEvents[K]) => void,
  ): Disposer {
    // 总线订阅本身返回幂等 Disposer，原样上交。
    return this.bus.subscribe(event, handler);
  }
}
