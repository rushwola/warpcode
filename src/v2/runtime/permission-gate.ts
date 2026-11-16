/**
 * 权限询问网关的生产实现：requestId 配对 + 投影询问 + 超时/abort 兜底。
 *
 * 回路（stage §10）：需要确认的组件调 request() → 生成 perm-N 配对 id、resolver 存 Map、
 * 投影 permissionRequested 给入口 → 入口经 carrier 的 respondPermission 指令调 respond()
 * 唤醒等待方。v1 的同类回路没有超时，v2 净新增 5 分钟无应答按 deny 收口，防 promise 永挂。
 *
 * 与 loader 的接缝：loader 只依赖 trust.ts 的 PermissionRequester 窄接口，本类是它的
 * 生产实现；α2 唯一真实用户是插件信任，α3 工具 PermissionGate 针复用同一机制。
 */
import type { PermissionResponse, RuntimeCommand } from "../contract/commands.js";
import type {
  PermissionRequestedPayload,
  ProjectionBus,
} from "../contract/events.js";
import type {
  PermissionPrompt,
  PermissionRequester,
} from "../plugins/loader/trust.js";

/** 默认超时：5 分钟无应答按 deny（stage §10）。 */
export const DEFAULT_PERMISSION_TIMEOUT_MS = 5 * 60_000;

interface PendingEntry {
  /** 幂等收口：应答/超时/abort 竞态时只有第一次调用生效。 */
  settle: (response: PermissionResponse) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** signal 监听的注销句柄，收口时移除避免泄漏。 */
  offAbort: (() => void) | undefined;
}

export class PermissionGate implements PermissionRequester {
  private seq = 0;
  private readonly pending = new Map<string, PendingEntry>();

  constructor(
    private readonly projection: ProjectionBus,
    private readonly timeoutMs: number = DEFAULT_PERMISSION_TIMEOUT_MS,
  ) {}

  /** 当前挂起询问数（测试断言 Map 无泄漏、dispose 完整性用）。 */
  get pendingCount(): number {
    return this.pending.size;
  }

  request(
    prompt: PermissionPrompt,
    signal?: AbortSignal,
  ): Promise<PermissionResponse> {
    const requestId = `perm-${++this.seq}`;

    return new Promise<PermissionResponse>((resolve) => {
      const entry: PendingEntry = {
        settle: (response) => {
          // 迟到应答（超时后用户才操作）直接忽略：条目已删即收口完毕。
          const current = this.pending.get(requestId);
          if (!current || current !== entry) return;
          if (entry.timer) clearTimeout(entry.timer);
          entry.offAbort?.();
          this.pending.delete(requestId);
          resolve(response);
        },
        timer: undefined,
        offAbort: undefined,
      };

      // unref：超时定时器不该凭一己之力钉住 Node 事件循环（CLI 退出路径靠显式 dispose）。
      entry.timer = setTimeout(() => entry.settle("deny"), this.timeoutMs);
      entry.timer.unref?.();

      if (signal) {
        const onAbort = (): void => entry.settle("deny");
        signal.addEventListener("abort", onAbort, { once: true });
        entry.offAbort = () => signal.removeEventListener("abort", onAbort);
      }

      this.pending.set(requestId, entry);
      // 先登记再投影：入口收到事件后应答时，Map 里必然已能找到 resolver。
      // 机制（配对/超时/abort/Map）与载荷形状解耦：按 prompt.kind 分支投影，
      // 新增询问类别只需要加宽 PermissionPrompt 联合并在此补一个成员。
      const payload: PermissionRequestedPayload =
        prompt.kind === "plugin_trust"
          ? {
              requestId,
              kind: "plugin_trust",
              plugin: prompt.plugin,
              hash: prompt.hash,
            }
          : {
              requestId,
              kind: "tool_confirm",
              tool: prompt.tool,
              risk: prompt.risk,
              title: prompt.title,
              detail: prompt.detail,
            };
      this.projection.emit("permissionRequested", payload);

      // 已 abort 的 signal 不会再派发 abort 事件（EventTarget 不回放历史事件），
      // 监听注册永远不会被触发；必须在登记后主动补一次检查，否则只能等超时收口。
      if (signal?.aborted) entry.settle("deny");
    });
  }

  /**
   * carrier respondPermission 指令的入口：按 id 配对唤醒。
   * 未知/已收口 id 静默忽略——迟到应答不是错误，吵闹只会让 UI 重试逻辑复杂化。
   */
  respond(requestId: string, response: PermissionResponse): void {
    this.pending.get(requestId)?.settle(response);
  }

  /** 指令形态的便捷重载，供 dispatcher 直接透传判别联合成员。 */
  respondCommand(command: Extract<RuntimeCommand, { kind: "respondPermission" }>): void {
    this.respond(command.requestId, command.response);
  }

  /** 关闭：全部挂起询问按 deny 收口并清定时器，保证 dispose 后无存活句柄。 */
  dispose(): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.offAbort?.();
      entry.settle("deny");
    }
    this.pending.clear();
  }
}
