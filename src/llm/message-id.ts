/**
 * 生成消息唯一标识
 * 格式：msg-时间戳(36进制)-6位随机数
 *
 * 用途：
 * - API round 分组（groupMessagesByApiRound）
 * - 消息去重
 * - 调试追踪
 */
export function generateMessageId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `msg-${timestamp}-${random}`;
}
