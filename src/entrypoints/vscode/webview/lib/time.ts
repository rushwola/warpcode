/**
 * 时间格式化工具。
 *
 * 轻量实现，不引入 dayjs 等依赖。
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

/**
 * 把一个日期字符串/时间戳格式化成相对时间（如 "5 分钟前"、"昨天"）。
 *
 * @param date - ISO 字符串或 Date 对象或时间戳（毫秒）
 * @param now - 基准时间，默认 Date.now()，主要用于测试
 */
export function formatRelativeTime(
  date: string | Date | number,
  now: number = Date.now(),
): string {
  const d = typeof date === "number" ? date : new Date(date).getTime();
  const diff = now - d;

  if (diff < 0) {
    // 未来的时间，直接显示 "刚刚"
    return "刚刚";
  }

  if (diff < MINUTE) {
    return "刚刚";
  }
  if (diff < HOUR) {
    const n = Math.floor(diff / MINUTE);
    return `${n} 分钟前`;
  }
  if (diff < DAY) {
    const n = Math.floor(diff / HOUR);
    return `${n} 小时前`;
  }
  if (diff < 2 * DAY) {
    return "昨天";
  }
  if (diff < WEEK) {
    const n = Math.floor(diff / DAY);
    return `${n} 天前`;
  }
  if (diff < MONTH) {
    const n = Math.floor(diff / WEEK);
    return n === 1 ? "1 周前" : `${n} 周前`;
  }
  if (diff < YEAR) {
    const n = Math.floor(diff / MONTH);
    return n === 1 ? "1 个月前" : `${n} 个月前`;
  }
  const n = Math.floor(diff / YEAR);
  return n === 1 ? "1 年前" : `${n} 年前`;
}

/**
 * 把时间戳格式化成 HH:MM（当天内）或 MM-DD HH:MM（更早）。
 * 用于消息时间戳显示。
 */
export function formatClockTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hh = pad(d.getHours());
  const mm = pad(d.getMinutes());
  // 跨天显示月-日
  if (
    d.getFullYear() !== now.getFullYear() ||
    d.getMonth() !== now.getMonth() ||
    d.getDate() !== now.getDate()
  ) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hh}:${mm}`;
  }
  return `${hh}:${mm}`;
}
