/**
 * 权限经：工具脉 before:guardedExecute 穴道上的 short-circuit 针（α3 核心设计四）。
 *
 * 决策矩阵（spec §7.1，三态：硬拒绝 / 自动放行 / 询问）：
 * - claim 已收口（未知工具）或无工具（装配错误）→ 放行，交给下游段体自身的处置；
 * - tool.readOnly === true → 自动放行，不调 classify（只读工具零摩擦）；
 * - classify → dangerous → 硬拒绝：不询问、不接受 allow-always 翻转，short-circuit；
 * - classify → read_only → 自动放行（非只读工具的只读子命令，如 bash 的 git status）；
 * - classify → workspace_write → 询问；allow-always 记进程内 Set，后续同名工具免问；
 * - classify → network_or_external → 每次必问，allow-always 对它不生效（不可降级）；
 * - 非只读且无 classify → 保守按 workspace_write 询问（resolveToolRisk 的缺省规则）。
 *
 * short-circuit 的收口纪律：不调 next() 时下游 guardedExecute/record 全部跳过，
 * 但 transcript 要求每个 tool_call 都有配对 tool_result，故拒绝时针自己写 outcome
 * 并调 commitToolOutcome 补做 record 的职责（push qi.results + 投影 Finished）。
 *
 * abort 语义：PermissionGate 把"询问期间 turn 被中断"收敛成 deny 应答而不是抛错，
 * 因此 await 回来后必须主动复查 qi.turn.abort——否则中断会被伪装成"用户拒绝"的
 * tool_result，turn 假跑完、turnAborted 生命周期事件丢失。复查命中即转抛
 * MeridianAbortError，由 turn-runner 的三分流 catch 收敛成 turnAborted。
 */
import type { ToolRiskLevel } from "../../../contract/qi.js";
import { MeridianAbortError } from "../../../kernel/index.js";
import type { NeedleHandler } from "../../../kernel/index.js";
import type { PermissionPrompt, PermissionRequester } from "../../loader/trust.js";
import { resolveToolRisk } from "../risk.js";
import { commitToolOutcome } from "../segments/record.js";
import { enterWaitingPermission, leaveWaitingPermission } from "./status.js";
import {
  TOOL_MERIDIAN,
  type ToolDefinition,
  type ToolTurnQi,
} from "../types.js";

/**
 * 权限超时判定阈值，与 runtime/permission-gate.ts 的 DEFAULT_PERMISSION_TIMEOUT_MS
 * 镜像（都是 5 分钟）。刻意不反向 import runtime：plugins 是被 runtime 组合的下层，
 * 反向依赖会破坏分层；两值的一致性由 permission-needle 单测显式断言锁住。
 */
export const PERMISSION_NEEDLE_TIMEOUT_MS = 5 * 60_000;

/** 拒绝 outcome 的 metadata.reason 三态（spec §7.2）。 */
export type PermissionDenyReason =
  | "dangerous_denied"
  | "user_denied"
  | "permission_timeout";

export interface PermissionNeedleOptions {
  /** 权限询问网关；生产是 PermissionGate，测试注入脚本化替身。 */
  permission: PermissionRequester;
  /** 超时判定阈值覆盖（测试调小）；缺省 5 分钟，与网关默认超时对齐。 */
  permissionTimeoutMs?: number;
  /** 时钟注入（测试用）；缺省 Date.now，vitest fake timer 下也能直接工作。 */
  now?: () => number;
  /** 详情入参 JSON 的最大长度，防止畸形超大入参撑爆问句帧。 */
  detailMaxChars?: number;
}

export function createPermissionNeedle(options: PermissionNeedleOptions): NeedleHandler {
  const permission = options.permission;
  const timeoutMs = options.permissionTimeoutMs ?? PERMISSION_NEEDLE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const detailMaxChars = options.detailMaxChars ?? 2000;

  /**
   * allow-always 的进程内记忆，key 是工具名（如 "bash"），只对 workspace_write 生效。
   * 闭包归属插件 EffectScope：插件 unmount 时针与本 Set 整体消失，不写盘、无全局残留；
   * 重启回到全询问，策略文件化是 DIY backlog（spec §7.4）。
   */
  const allowAlways = new Set<string>();

  /** 拒绝收口：写 error outcome + 补做 record 职责；调用方负责"不调 next()"。 */
  function shortCircuitDeny(
    qi: ToolTurnQi,
    tool: ToolDefinition,
    reason: PermissionDenyReason,
    risk: ToolRiskLevel,
    cause: string,
  ): void {
    const { call } = qi.toolExecution;
    qi.toolExecution.risk = risk;
    qi.toolExecution.outcome = {
      toolCallId: call.id,
      name: tool.name,
      // 文案对齐 v1 风格 "Permission denied: ..."，模型读到后可换路或放弃调用。
      content: `Permission denied: ${cause}`,
      isError: true,
      metadata: { reason, risk },
    };
    commitToolOutcome(qi);
  }

  /** 工具未提供 describeConfirm 时的通用问句：标题讲风险级别，详情给入参 JSON。 */
  function defaultConfirm(
    tool: ToolDefinition,
    risk: Exclude<ToolRiskLevel, "read_only" | "dangerous">,
    input: unknown,
  ): { title: string; detail: string } {
    let detail: string;
    try {
      // 入参来自模型生成的 JSON，理论上可序列化；try/catch 防 DIY 工具传入非常规值。
      detail = JSON.stringify(input);
    } catch {
      detail = String(input);
    }
    if (detail.length > detailMaxChars) {
      detail = `${detail.slice(0, detailMaxChars)}…（详情已截断）`;
    }
    const riskLabel =
      risk === "network_or_external" ? "联网/外部状态（每次必问）" : "工作区写入";
    return {
      title: `工具 ${tool.name} 请求授权（${riskLabel}）`,
      detail,
    };
  }

  return async (rawQi, next) => {
    const qi = rawQi as unknown as ToolTurnQi;
    const state = qi.toolExecution;

    // claim 段已写 outcome（未知工具）：没有授权对象，放行让 guardedExecute no-op、
    // record 正常收口，权限针不改变未知工具的既有处置路径。
    if (state.outcome) {
      await next();
      return;
    }
    const tool = state.tool;
    if (!tool) {
      // 无工具又无 outcome 只可能是装配被误改（claim 没跑），交给 guardedExecute loud fail。
      await next();
      return;
    }

    // 只读工具零摩擦：不调 classify、不询问（read_file 等样本工具走这条）。
    if (tool.readOnly) {
      await next();
      return;
    }

    // 非只读工具：这里完成分级并落 state.risk，guardedExecute 段复用、不再二次调 classify。
    const risk = resolveToolRisk(tool, state.call.input);
    state.risk = risk;

    // 安全地板：dangerous 硬拒绝，发生在 allow-always 集合检查之前，任何记忆都不能翻转。
    if (risk === "dangerous") {
      shortCircuitDeny(
        qi,
        tool,
        "dangerous_denied",
        risk,
        "风险分级 dangerous 的操作被安全地板硬拒绝，不接受授权翻转",
      );
      return;
    }

    // 非只读工具的 classify 也可能产出 read_only（bash 只读子命令），对齐 v1 自动放行。
    if (risk === "read_only") {
      await next();
      return;
    }

    // workspace_write 可被进程内 allow-always 记忆免问；network_or_external 不可降级，
    // 即使工具名命中集合也照样往下走询问。
    if (risk === "workspace_write" && allowAlways.has(tool.name)) {
      await next();
      return;
    }

    // 工具相关文案归工具（describeConfirm），针不认识 bash 语法；缺省走通用问句。
    const { title, detail } =
      tool.describeConfirm?.(state.call.input) ?? defaultConfirm(tool, risk, state.call.input);

    const prompt: PermissionPrompt = {
      kind: "tool_confirm",
      tool: tool.name,
      risk,
      title,
      detail,
    };
    const startedAt = now();
    // β2：真实询问前后投影 waiting_permission → running 往返（status.ts 收口）。
    // 启动期插件信任询问不经过工具脉针，天然不会触发这个迁移。
    enterWaitingPermission(qi);
    const response = await permission.request(prompt, qi.turn.abort);

    // 关键复查：网关把 abort 收敛成 deny，这里把"中断"与"拒绝"重新分开。
    // abort 路径刻意不调 leaveWaitingPermission：状态直接交给 turn-runner 收口 aborting。
    if (qi.turn.abort.aborted) {
      throw new MeridianAbortError(TOOL_MERIDIAN);
    }
    // 允许/拒绝/超时都先回 running——拒绝后 turn 仍要继续（short-circuit 写 outcome），
    // 停在 waiting 会让后续工具调用与 turn 终态的状态机语义失真。
    leaveWaitingPermission(qi);

    if (response === "allow-once") {
      await next();
      return;
    }
    if (response === "allow-always") {
      // 只记忆 workspace_write；network 级别不入集（下次询问照旧），但本次应答仍然放行。
      if (risk === "workspace_write") allowAlways.add(tool.name);
      await next();
      return;
    }

    // deny：窄接口下"超时未答"与"人工拒绝"都是 deny，用耗时与阈值区分 reason，
    // 让 sessions 审计能区分"没人应答（5 分钟兜底）"与"明确拒绝"。
    const reason: PermissionDenyReason =
      now() - startedAt >= timeoutMs ? "permission_timeout" : "user_denied";
    const cause =
      reason === "permission_timeout"
        ? "授权询问超时未应答，网关按拒绝收口"
        : "用户拒绝执行该工具调用";
    shortCircuitDeny(qi, tool, reason, risk, cause);
    // 刻意不调 next()：short-circuit，outcome 已在上面自带收口。
  };
}
