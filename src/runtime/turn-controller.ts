/**
 * v0.19 Turn 生命周期控制器。
 *
 * TurnController 封装"当前正在进行的这一 turn"的生命周期状态：
 * - 一个 AbortSignal，用于把用户发起的中断传播到模型流 / 工具 / ShellProvider / 子 agent / hook。
 * - 一个 settled Promise，它不仅代表 runAgent 返回，还代表 transcript 修复完成、
 *   计数器落定、session log 写完。中断重发时，新 turn 必须 `await current.settled`
 *   才能启动，确保看到的是修复完整的 history。
 *
 * 设计上刻意保持极简：不内置状态机（状态机在 AgentRuntime.transition() 里），
 * 只负责"信号 + 完成契约"两件事。TurnController 与 PermissionMode 正交：
 * 权限模式仍由 PermissionGate 独立管理，二者禁止合并进同一 FSM（见 design v0.19 §4）。
 */

/**
 * Turn 生命周期状态机的 5 个状态（设计 v0.19 §4.1）。
 *
 * - idle                没有 turn 在运行，可接收新消息
 * - running             turn 正在执行（模型流 / 工具 / 子 agent / hook）
 * - waiting_permission  running 的子状态：loop 暂停在权限审批上（仍占用 turn slot）
 * - aborting            用户已请求中断，正在等待进行中的流/工具 settle 并修复 transcript
 * - error               上一 turn 异常终止的终态（可恢复：下一次 send 自动回到 running）
 *
 * 这个枚举只描述 turn 生命周期。权限模式（default/acceptEdits/plan/bypassPermissions/dontAsk）
 * 继续由 PermissionGate 独立持有，二者正交。
 */
export type TurnStatus =
  | "idle"
  | "running"
  | "waiting_permission"
  | "aborting"
  | "error";

/**
 * Turn 的最终结局。
 *
 * - completed：turn 正常结束（模型自然说完或达到 max turns）。
 * - aborted：被用户中断（Stop 按钮或中断重发），transcript 已修复。
 * - error：异常终止。
 *
 * runtime 在清理完成后用 complete() resolve settled Promise。
 */
export type TurnOutcome = "completed" | "aborted" | "error";

/**
 * 单次 turn 的生命周期句柄。
 *
 * 由 AgentRuntime 在进入 running 时创建，在 turn 结束（含清理）后置空。
 * `abort()` 幂等：重复调用不会重复 kill，只记录第一次的原因。
 */
export class TurnController {
  readonly id: string;

  /** 内部 AbortController，signal 对外暴露给执行链。 */
  private readonly controller = new AbortController();

  /** 透传给 runAgent / provider / ToolExecutor / 各工具的中断信号。 */
  readonly signal: AbortSignal = this.controller.signal;

  /** 是否已被请求中断。abort 幂等：只记录第一次。 */
  private aborted = false;
  private abortReason: string | undefined;

  /**
   * turn 真正结束（含 transcript 修复与 session log 写完）才 resolve 的 Promise。
   * 中断重发路径必须 await 它，才能保证新 turn 看到修复完整的 history。
   * resolve 由 runtime 在清理完成后调用 complete() 触发。
   */
  readonly settled: Promise<TurnOutcome>;
  private resolveSettled!: (outcome: TurnOutcome) => void;
  private settledDone = false;

  constructor(id: string) {
    this.id = id;
    this.settled = new Promise<TurnOutcome>((resolve) => {
      this.resolveSettled = resolve;
    });
  }

  /** 是否已请求中断。 */
  get isAborted(): boolean {
    return this.aborted;
  }

  /** 中断原因（未中断时为 undefined）。 */
  get reason(): string | undefined {
    return this.abortReason;
  }

  /**
   * 请求中断本 turn。幂等：已中断则直接返回，不重复 abort。
   *
   * AbortController.abort(reason) 会让所有持有 signal 的执行点（模型流 for-await、
   * bash 进程监听、HTTP fetch、权限等待 Promise）收到中止信号。
   */
  abort(reason = "user_cancelled"): void {
    if (this.aborted) return;
    this.aborted = true;
    this.abortReason = reason;
    // 给 signal 一个可读的 reason，便于 catch 块 / abort 事件区分中断与真实错误。
    this.controller.abort(new TurnAbortedError(reason));
  }

  /**
   * runtime 在 transcript 修复完成、session log 写完后调用，resolve settled。
   * 幂等：重复调用不会二次 resolve（Promise 本身也只会 settle 一次，这里再加一道保险）。
   */
  complete(outcome: TurnOutcome): void {
    if (this.settledDone) return;
    this.settledDone = true;
    this.resolveSettled(outcome);
  }
}

/**
 * 用作 AbortController.abort() 的 reason，便于在 catch 块里区分"被用户中断"
 * 与"真实执行错误"：前者应走 aborting 收敛，后者走 error 收敛。
 *
 * 工具/执行器在 try/catch 里若捕获到此错误，应转成 cancelled 结果而非 isError。
 */
export class TurnAbortedError extends Error {
  constructor(reason: string) {
    super(`Turn aborted: ${reason}`);
    this.name = "TurnAbortedError";
  }
}
