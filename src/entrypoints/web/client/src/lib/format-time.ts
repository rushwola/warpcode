/**
 * 消息时间戳的纯函数格式化（无 React、无副作用，可独立单测）。
 *
 * 拆成独立模块而不是塞进组件：同一套"今天只显时分 / 今年补月日 / 跨年补年份"规则
 * 既要给气泡时间行用，也要给 <time title> 的完整时间用；纯函数还能以固定 now 注入
 * 测试，不依赖测试运行的真实时钟。
 */

/** 两位补零：9 → "09"，12 → "12"。 */
function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 两个时刻是否落在本地时区的同一个自然日。 */
function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * 气泡时间行的简短格式（now 由调用方注入，组件传 Date.now()，测试传固定值）：
 * - 今天：HH:MM（对话节奏主要看时分，日期是噪音）；
 * - 今年但非今天：MM-DD HH:MM；
 * - 跨年：YYYY-MM-DD HH:MM（没有年份会把去年消息误读成近期）。
 */
export function formatMessageTime(timestamp: number, now: number): string {
  const time = new Date(timestamp);
  const current = new Date(now);
  const clock = `${pad2(time.getHours())}:${pad2(time.getMinutes())}`;
  if (isSameDay(time, current)) return clock;
  const monthDay = `${pad2(time.getMonth() + 1)}-${pad2(time.getDate())} ${clock}`;
  if (time.getFullYear() === current.getFullYear()) return monthDay;
  return `${time.getFullYear()}-${monthDay}`;
}

/**
 * 悬停 title 的完整本地时间：YYYY-MM-DD HH:MM:SS。
 * 与气泡短格式互补——短格式省掉的秒与日期在这里全部可查。
 */
export function formatFullTime(timestamp: number): string {
  const time = new Date(timestamp);
  return (
    `${time.getFullYear()}-${pad2(time.getMonth() + 1)}-${pad2(time.getDate())} ` +
    `${pad2(time.getHours())}:${pad2(time.getMinutes())}:${pad2(time.getSeconds())}`
  );
}
