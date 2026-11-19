/**
 * 主循环引擎（v2.1-L1）：把"一条主脉反复跑圈直到元神收口"从 turn-runner 插件
 * 下沉为内核通用机制。
 *
 * 设计边界（L1 内核只认识三要素，防止业务重新渗入）：
 * 1. primaryMeridian：循环跑哪条脉（名字来自人体声明，内核不固化 "central"）；
 * 2. maxSteps：空转保护上限，引擎强制；
 * 3. shouldContinue：每圈结束由调用方告诉引擎是否继续——阶段 1 适配层临时从
 *    qi.decision 换算，阶段 2 起统一读 qi.spirit.hasNext。内核因此不认识任何
 *    具体决策结构（decision/messages/toolCalls 都不读）。
 *
 * 引擎不发投影事件、不造 qi（makeQi 是调用方的事）、不 import contract 层错误：
 * abort/step-limit 以结构化 outcome 返回，由外层（turn-runner 适配插件）翻译成
 * turnAborted/turnComplete 投影；其余异常原样 rethrow，保持错误 instanceof 不丢。
 */
import { MeridianAbortError } from "./errors.js";
import type { Kernel } from "./kernel.js";
import type { Qi } from "./types.js";

/** 一次人体运行的收口方式：正常收圈 / 触步数保护 / 被中断。 */
export type BodyRunStatus = "completed" | "step-limit" | "aborted";

export interface BodyRunOutcome {
  status: BodyRunStatus;
  /** 实际跑完的圈数（至少为 0：首圈前就 abort 的边界）。 */
  steps: number;
}

/**
 * 引擎规格。signal 由调用方持有（turn 级 AbortController），引擎只读取不创建，
 * 因为同一信号还要穿透到模型流等引擎之外的组件。
 */
export interface BodyEngineSpec<Q extends Qi> {
  primaryMeridian: string;
  maxSteps: number;
  signal: AbortSignal;
  /** 续圈判定：true 再跑一圈，false 收口。封装人体自己的 qi 契约。 */
  shouldContinue(qi: Q): boolean;
  /**
   * 每圈开始的通用同步点，step 从 1 起。引擎不认识具体 qi 字段（如 TurnQi.step），
   * 由调用方在此把圈数写进自己的 qi 形状——base 的 ru 段依赖它做续圈幂等。
   */
  onStep?(qi: Q, step: number): void;
}

/**
 * 跑一个完整人体循环。
 *
 * 与旧 turn-runner while(true) 的等价性（阶段 1 零回归依据）：
 * - step 先自增再判上限，超限即停（旧 L122-123）；
 * - 每圈 runMeridian 后问 shouldContinue，true 继续、false break（旧 L124-126）；
 * - MeridianAbortError 或 signal.aborted 归为 aborted，不再向上抛（旧 L130-135）；
 * - 其他错误原样抛出，交给外层三分流的 error 分支。
 */
export async function runBody<Q extends Qi>(
  kernel: Kernel,
  qi: Q,
  spec: BodyEngineSpec<Q>,
): Promise<BodyRunOutcome> {
  let steps = 0;
  try {
    while (true) {
      steps += 1;
      if (steps > spec.maxSteps) {
        return { status: "step-limit", steps: steps - 1 };
      }
      spec.onStep?.(qi, steps);
      await kernel.runMeridian(spec.primaryMeridian, qi);
      if (!spec.shouldContinue(qi)) {
        return { status: "completed", steps };
      }
    }
  } catch (error) {
    // mou 段已把流内 AbortError 收敛成 MeridianAbortError；signal 兜底防新段漏收敛，
    // 与旧 runner 的双重判定保持同一语义。
    if (error instanceof MeridianAbortError || spec.signal.aborted) {
      return { status: "aborted", steps };
    }
    throw error;
  }
}
