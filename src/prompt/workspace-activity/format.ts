/**
 * v1.2.1 PR 4：workspaceActivity 动态段渲染辅助。
 *
 * 独立模块（不依赖 agent-runtime）以便单测，无副作用。
 * 暴露 formatRelativeTime 让 inject 模块和后续 UI 复用同一时间文案。
 */

/**
 * 把 epoch ms 距离 now 的时间差渲染成短文案。
 *
 * 文案风格：紧凑（与 `<workspace_activity>` 段字体大小匹配）、英文短词、
 * 不带时间戳精度（不以秒/毫秒为单位——activity 段不是 timer）。
 *
 * 边界：
 *  - 0..60s: "just now"
 *  - 1..60min: "X min ago"
 *  - 1..24h: "X hr ago"
 *  - > 24h: "X d ago"
 *  - 未来时间（openedAt > now）：退回 "just now"（clock skew 防御）
 */
export function formatRelativeTime(openedAt: number, now: number): string {
  const diffSec = Math.max(0, Math.floor((now - openedAt) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} min ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} hr ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} d ago`;
}
