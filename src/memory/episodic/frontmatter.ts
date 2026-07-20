/**
 * v0.12 Memory 使用的最小 frontmatter 解析器。
 *
 * 刻意不引入 YAML 依赖：当前 schema 只有 type/slug/created/updated/why
 * 五个扁平字符串字段，不需要完整 YAML 的嵌套、数组、锚点等复杂能力。
 *
 * 支持格式：
 * ---
 * key: value
 * quoted: "value: with colon"
 * ---
 * markdown body
 */

export type ParsedFrontmatter = {
  attrs: Record<string, string>;
  content: string;
};

/** 解析 `---` 包裹的扁平 key:value frontmatter。 */
export function parseFrontmatter(raw: string): ParsedFrontmatter | null {
  if (!raw.startsWith("---\n")) return null;

  const closing = raw.indexOf("\n---\n", 4);
  if (closing < 0) return null;

  const header = raw.slice(4, closing);
  const attrs: Record<string, string> = {};

  for (const line of header.split("\n")) {
    if (!line.trim()) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) return null;

    const key = line.slice(0, separator).trim();
    const rawValue = line.slice(separator + 1).trim();
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key)) return null;

    attrs[key] = decodeValue(rawValue);
  }

  return {
    attrs,
    content: raw.slice(closing + 5).trim(),
  };
}

/** 把扁平字符串对象序列化为 frontmatter（含开闭分隔线）。 */
export function stringifyFrontmatter(attrs: Record<string, string>): string {
  const lines = Object.entries(attrs).map(
    ([key, value]) => `${key}: ${encodeValue(value)}`,
  );
  return `---\n${lines.join("\n")}\n---`;
}

function decodeValue(value: string): string {
  // stringifyFrontmatter 对含特殊字符的值使用 JSON 字符串；这里对应解码。
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // 无效引号值退回原始文本，由上层字段校验决定是否跳过文件。
    }
  }
  return value;
}

function encodeValue(value: string): string {
  // 只有安全、简单的一行文本不加引号，保持文件对人类可读。
  if (/^[a-zA-Z0-9_./-]+$/.test(value)) return value;
  return JSON.stringify(value);
}
