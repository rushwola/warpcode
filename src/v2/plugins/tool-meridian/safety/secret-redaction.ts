/**
 * 【α3 安全叶子·v1 搬运副本】
 * 出处：v1 src/tools/secret-redaction.ts（v1.2.2 冻结）。逐字复制、只搬运不重写；
 * 不能直接 import v1 树的原因与漂移锁机制见同目录 bash-risk.ts 的头部说明。
 * α3 消费者是工具脉的安全 after 针（needles/safety.ts，M5）：工具 outcome 折回前统一脱敏。
 */

/**
 * 命令输出中的 secret 脱敏。
 *
 * 命令的 stdout / stderr 在回灌模型 / 写日志前，对“看起来像密钥 / token / 密码”的内容打码，
 * 避免命令意外打印出敏感信息后被记录或外泄。
 *
 * 这是**启发式**（secret-like = 疑似）：靠模式匹配识别常见 secret 形态，无法 100% 准确，
 * 也无法覆盖所有自定义格式。它和环境变量白名单一起构成纵深防御——白名单减少 secret 进入
 * 命令的机会，脱敏兜底命令仍打印出来的情况。是 defense-in-depth，不是绝对保证。
 */

export type RedactionResult = {
  /** 脱敏后的文本。 */
  text: string;
  /** 是否发生了脱敏。 */
  redacted: boolean;
};

/**
 * 各类 secret 模式。
 *
 * 每条规则把命中部分替换为带少量前缀的打码串，既隐藏敏感值，又保留“这是哪类 secret”的线索，
 * 方便用户判断（例如 `sk-***` 一看就知道是 OpenAI 风格 key）。
 */
const REDACTION_RULES: Array<{ pattern: RegExp; replace: (match: string, ...groups: string[]) => string }> = [
  /** 带已知前缀的 token：sk-、ghp_、gho_、github_pat_、xoxb-、AKIA 等。 */
  {
    pattern: /\b(sk-|ghp_|gho_|ghu_|ghs_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{6,}/g,
    replace: (_m, prefix: string) => `${prefix}***`,
  },
  /** -----BEGIN ... PRIVATE KEY----- ... -----END ... ----- 块。 */
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: () => "-----BEGIN PRIVATE KEY----- *** -----END PRIVATE KEY-----",
  },
  /** key=value 形态：API_KEY=xxx、token: xxx、password=xxx（值是较长的非空白串）。 */
  {
    pattern: /\b(api[_-]?key|secret|token|password|passwd|access[_-]?token|auth[_-]?token)\b(\s*[:=]\s*)("?)([^\s"]{6,})\3/gi,
    replace: (_m, key: string, sep: string, quote: string) => `${key}${sep}${quote}***${quote}`,
  },
];

/**
 * 对一段文本做 secret 脱敏。
 *
 * 依次套用各条规则；任一规则命中即标记 redacted。纯函数，无副作用，便于测试和复用
 * （未来非 bash 的输出也可以用它）。
 */
export function redactSecrets(text: string): RedactionResult {
  let result = text;

  for (const rule of REDACTION_RULES) {
    result = result.replace(rule.pattern, rule.replace as (...args: string[]) => string);
  }

  return {
    text: result,
    redacted: result !== text,
  };
}
