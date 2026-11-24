/**
 * turn-runner 插件：中脉的驱动者，turn **终态**状态机的唯一维护者。
 *
 * 内核只负责"跑一遍经络"，一个 turn 跑几遍、何时收 turn 是装配层的事——本插件
 * 把 §8.1 生命周期落成 turnRunner 脏腑：互斥 → 快照 → 预热 → 造气 → while 跑中脉
 * → 三分流收尾 → release。段体（base 插件）不做循环判断、不写 turn.state，
 * 终态迁移收口在这里，避免状态机出现两个真相源。
 *
 * β2 分工例外（waiting_permission 挂账关闭）：工具脉权限针拥有询问期间的
 * waiting_permission ↔ running 往返中间态（收口在 tool-meridian/needles/status.ts），
 * 因为询问的唯一真实发起者就是那根针；本插件仍独占 done/error/aborting 三个终态。
 *
 * 它本身是普通插件：替换循环策略走同一套 mount/unmount（§8.3），
 * kernel 经工厂入参显式注入，不经脏腑查找（驱动是内核的直接使用者，不是被依赖项）。
 */
import type { Kernel, Plugin, TurnState } from "../../kernel/index.js";
import type { ProjectionBus } from "../../contract/events.js";
import { RuntimeBusyError } from "../../contract/errors.js";
import type { TurnQi } from "../../contract/qi.js";

/**
 * 把 turn 错误归一化为 JSON 安全形状。
 *
 * 为什么必须在发射点归一化：投影载荷要过 HTTP/WS 导线（β2 第二载体），
 * Error 实例经 JSON.stringify 会丢成 `{}`——in-process 载体拿到的是类实例、
 * WS 载体拿到的是空对象，双载体符合性在这一帧必然裂开。与 debug 脏腑
 * normalizeError、HTTP 边界 sendError 同纪律：堆栈不离开进程，名称与消息可过导线。
 * rejection 通道仍回抛原始 Error 实例（程序化 await 的 instanceof/.name 判断不变），
 * 只有投影事件走归一化副本。
 */
function normalizeTurnError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: "Error", message: String(error) };
}

/** 空转保护：单 turn 最多跑多少遍中脉（§8.3，防 tool loop 失控）。 */
export const DEFAULT_MAX_STEPS = 20;
/** 中脉名，与 base 插件 CENTRAL_MERIDIAN 保持一致；驱动按名寻址。 */
const CENTRAL_MERIDIAN = "central";

export interface TurnRunnerZang {
  /** 跑一个完整 turn；已有 turn 在跑时同步抛 RuntimeBusyError（async 下走 rejection）。 */
  runTurn(userText: string): Promise<void>;
  /** 中断当前 turn：abort 信号穿透到模型流与所有针/段边界；无 turn 时 no-op。 */
  abortTurn(): void;
  /** 是否有 turn 在飞（单 turn 互斥的外部观察面）。 */
  readonly active: boolean;
}

/** 引擎运行参数：当前 turn 该跑哪条主脉、最多跑几圈、带什么人格。 */
export interface TurnEngineParams {
  primaryMeridian: string;
  maxSteps?: number;
  persona?: TurnQi["persona"];
}

export interface TurnRunnerOptions {
  kernel: Kernel;
  /** 测试可调小的步数上限；生产用 DEFAULT_MAX_STEPS。 */
  maxSteps?: number;
  /**
   * v2.1-L1：每个 turn 开始时现取的引擎参数（来自当前绑定人体的声明）。
   * 返回 undefined 表示未绑定人体，回退 central + 构造期 maxSteps——v2.0 行为逐字不变。
   * 回调而非静态值：用户切换人体后下一个 turn 必须立刻跟随，不能缓存启动时的主脉名。
   */
  engineParams?: () => TurnEngineParams | undefined;
}

export function createTurnRunnerPlugin(options: TurnRunnerOptions): Plugin {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;

  return {
    name: "turn-runner",
    setup(ctx) {
      const kernel = options.kernel;
      /** 互斥位：turn 级（非 step 级），整个 while 循环期间为 true。 */
      let running = false;
      /** 当前 turn 的中断控制器；turn 结束清回 undefined。 */
      let controller: AbortController | undefined;
      /** turnId 单调序号，确定性格式 turn-N，测试可直接断言。 */
      let seq = 0;

      const runner: TurnRunnerZang = {
        get active() {
          return running;
        },
        abortTurn() {
          controller?.abort();
        },
        async runTurn(userText) {
          // 互斥检查放在第一行：busy 时拒绝，绝不排队（v1 同语义）。
          if (running) throw new RuntimeBusyError();
          running = true;

          seq += 1;
          const turnId = `turn-${seq}`;
          const ac = new AbortController();
          controller = ac;
          // turn 级装配快照：在飞期间任何 mount/unmount/replace 都不影响本 turn。
          const handle = kernel.snapshot();

          try {
            // C3 硬要求：locator 同步读只返回已构造实例，先预热本 turn 全部依赖。
            // "tools" 条件预热：工具脉未装载的人体没有这个 key，preheat 未注册 key
            // 会 loud fail，故先经 serviceKeys 守卫——卸掉工具脉即退回 α2 纯对话（spec §9.4）。
            const preheatKeys = ["projection", "llm", "sessions"];
            if (kernel.serviceKeys().includes("tools")) preheatKeys.push("tools");
            await kernel.preheat(...preheatKeys);
            const projection = handle.zang.projection as ProjectionBus;

            const qi: TurnQi = {
              messages: [],
              turn: { id: turnId, state: "running", abort: ac.signal },
              step: { index: 0 },
              zang: handle.zang,
              userText,
              results: [],
            };

            // v2.1-L1 人格注入：系统提示作为本 turn 的第一条消息，ru 段随后折入用户消息。
            // 仅当绑定人体且声明了 systemPrompt 时存在，v2.0 无 persona 路径零变化。
            const engineParams = options.engineParams?.();
            if (engineParams?.persona) {
              qi.persona = engineParams.persona;
              if (engineParams.persona.systemPrompt) {
                qi.messages.push({
                  id: `${turnId}-system`,
                  role: "system",
                  content: [{ type: "text", text: engineParams.persona.systemPrompt }],
                });
              }
            }

            // 用户文本先于 turnStarted 上总线：环回放按发射序到达客户端，用户气泡
            // 天然排在助手"思考中"气泡之前，与真实对话时序一致。β2 dogfood 前用户
            // 文本只存在于客户端本地乐观态，刷新即失忆；本帧让它进入环形缓冲，获得与
            // 助手消息对称的存活窗口。text 直接取 runTurn 入参——同一份 userText 随后
            // 由 ru 段折进消息轨，这里不回头读 qi，避免驱动与段体之间出现第二个真相源。
            projection.emit("userMessageStarted", { turnId, text: userText });
            projection.emit("turnStarted", { turnId });
            projection.emit("statusChanged", { state: "running" });

            try {
              // 神气相合循环下沉为内核 runBody（v2.1-L1 引擎等价迁移）：
              // 本适配层只保留 TurnQi 形状与三分流投影，循环/步数/abort
              // 收口由引擎按 outcome 表达。续圈只读 mou 段写入的标准位 qi.spirit，
              // 引擎因此不认识 decision/toolCalls 等业务结构（阶段 2 收口）。
              // 主脉名与步数上限每个 turn 现取自当前绑定人体；未绑定时回退 central，
              // 与 v2.0 行为逐字一致（这是"自定义主脉能跑 turn"的唯一接入点）。
              // 复用上方已读取的 engineParams：一个 turn 内参数固定，不二次回调。
              const outcome = await kernel.runBody(qi, {
                primaryMeridian: engineParams?.primaryMeridian ?? CENTRAL_MERIDIAN,
                maxSteps: engineParams?.maxSteps ?? maxSteps,
                signal: ac.signal,
                onStep: (turnQi, step) => {
                  turnQi.step.index = step;
                },
                shouldContinue: (turnQi) => turnQi.spirit?.hasNext === true,
              });
              if (outcome.status === "aborted") {
                // 信号兜底：mou 段已把流内 AbortError 收敛成 MeridianAbortError，
                // 引擎再判一次 signal，防未来新段体漏收敛。
                finish(qi.turn, "aborting", projection);
                projection.emit("turnAborted", { turnId });
                return;
              }
              if (outcome.status === "step-limit") {
                // 规格分歧记录：§8.3 文字写"emit turnError"，但 §9.1 事件表与
                // TurnCompleteReason 契约给了 "step-limit"。按事件表实现——空转保护
                // 是"带原因的正常收 turn"而非异常，UI 可据 reason 区分模型自停与 harness 截断。
                // 旧 StepLimitError 抛出路径改为引擎 outcome，错误类保留在 contract/errors。
                finish(qi.turn, "done", projection);
                projection.emit("turnComplete", { turnId, reason: "step-limit" });
                return;
              }
              finish(qi.turn, "done", projection);
              projection.emit("turnComplete", { turnId, reason: "normal" });
            } catch (error) {
              finish(qi.turn, "error", projection);
              // 投影走 JSON 安全副本（见 normalizeTurnError 头注），rejection 仍带原 Error。
              projection.emit("turnError", { turnId, error: normalizeTurnError(error) });
              // 事件与异常双路投递：UI 走 turnError 投影，程序化 await 调用方
              //（carrier dispatcher、测试）也能靠 rejection 感知失败。finally 仍保证 release。
              throw error;
            }
          } finally {
            // 快照句柄释放后，被替换下来的旧版脏腑才允许 dispose；互斥位无条件复位。
            handle.release();
            running = false;
            controller = undefined;
          }
        },
      };

      // 驱动不 inject 任何脏腑：构造期无依赖，运行期经 kernel 快照自行解析。
      ctx.service("turnRunner", () => runner);
    },
  };
}

/**
 * 终态迁移的唯一写入口：同步气上的状态机字段并投影 statusChanged。
 * 段体不许碰 turn.state，终态全部迁移收口于此，保证状态机只有一个维护者。
 *
 * 不变量：state 只可能是 done/error/aborting——waiting_permission/running 的往返
 * 归工具脉权限针（needles/status.ts），finish 永不接收 waiting_permission；
 * qi 初始即为 running，故 running 也不经本函数投影。
 */
function finish(turn: { state: TurnState }, state: TurnState, projection: ProjectionBus): void {
  turn.state = state;
  projection.emit("statusChanged", { state });
}
