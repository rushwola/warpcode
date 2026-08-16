/**
 * 把"配置 + 本机状态 + 信任记录"归约为单一连接意图（spec §5.4/§5.5）。
 *
 * 短路顺序：
 *   1. 配置 enabled:false            → disabled
 *   2. 本机 state：
 *        reason:"manual"             → disabled（用户主动关，可一键开回）
 *        reason:"denied"             → denied（信任卡片拒过，不再弹）
 *   3. 来源全局配置                  → connect（用户自己配置，预信任）
 *   4. 信任表指纹匹配                → connect
 *   5. 其余                          → untrusted（待审批）
 *
 * 四个意图对应 §14.1 的 mcpServerStatus 事件，语义不要混淆：
 * disabled 是用户主动关、untrusted 是待审批、denied 是明确拒绝。
 */
import type { ResolvedMcpServerConfig } from "../config/types.js";
import { isTrusted, type TrustFile } from "./trust.js";
import { getServerState, type StateFile } from "./state.js";

export type ServerIntent = "connect" | "disabled" | "untrusted" | "denied";

export function resolveServerIntent(
  server: ResolvedMcpServerConfig,
  trust: TrustFile,
  state: StateFile,
): ServerIntent {
  // 1. 配置级禁用（团队共享的 enabled:false）。
  if (server.enabled === false) return "disabled";

  // 2. 本机开关 / 拒绝记录。
  const localState = getServerState(state, server.id);
  if (localState) {
    if (localState.reason === "denied") return "denied";
    return "disabled"; // reason: "manual"
  }

  // 3. 全局配置预信任。
  if (server.source === "global-jsonc") return "connect";

  // 4. 项目级 server：指纹匹配才免审批。
  if (isTrusted(server, trust)) return "connect";

  // 5. 开着但没信任（或指纹变了）→ 弹审批。
  return "untrusted";
}
