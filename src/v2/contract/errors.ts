/**
 * v2 树自有的运行时错误类。
 *
 * src/utils/ 不在 v2 的 v1 叶子白名单内，因此不继承 v1 WarpcodeError；
 * 风格与之一致：extends Error、手动 this.name、可带 ES2022 cause。
 */

/** 已有 turn 在运行时又收到 turn 指令——单 turn 互斥拒绝（语义对齐 v1 RuntimeBusyError）。 */
export class RuntimeBusyError extends Error {
  constructor(message = "runtime 忙：已有 turn 在运行，请等待其结束或先中断") {
    super(message);
    this.name = "RuntimeBusyError";
  }
}

/** 单个 turn 的 step 数超过上限——防模型空转的保护性收口。 */
export class StepLimitError extends Error {
  constructor(readonly limit: number) {
    super(`step 上限 ${limit}：turn 未在限定步数内收敛`);
    this.name = "StepLimitError";
  }
}
