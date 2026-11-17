/**
 * WS 重连退避策略（β2 M4）。
 *
 * 分层纪律：HttpWsCarrier 只给 reconnect(since) 机制，本模块是 store 层的策略——
 * 纯函数计算延迟，不碰定时器/socket，node 环境下可确定性单测（random 注入）。
 * 节奏：250ms 起步、翻倍增长、10s 封顶，叠加 ±20% 抖动防多客户端同步雷击。
 */

export const RECONNECT_BASE_MS = 250;
export const RECONNECT_MAX_MS = 10_000;
/** 抖动比例：实际延迟在指数值的 [1-JITTER, 1+JITTER] 区间内。 */
const JITTER_RATIO = 0.2;
/** 兜底下限：极端抖动下也不产生 0ms 忙等循环。 */
const MIN_DELAY_MS = 50;

/**
 * 第 attempt 次重连（0 起）的等待毫秒数。
 * @param attempt 已连续失败的重连次数（open 后由 store 归零）
 * @param random 随机源注入，测试传固定值（如 () => 0.5）可得无抖动确定性序列
 */
export function backoffDelayMs(attempt: number, random: () => number = Math.random): number {
  const exponential = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempt);
  const jitterFactor = 1 + (random() * 2 - 1) * JITTER_RATIO;
  return Math.max(MIN_DELAY_MS, Math.round(exponential * jitterFactor));
}
