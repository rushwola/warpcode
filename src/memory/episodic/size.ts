/** UTF-8 字节大小与安全截断工具。 */

/**
 * 把字符串截断到不超过 maxBytes 的 UTF-8 字节数，且不会切断 Unicode code point。
 */
export function truncateUtf8(
  value: string,
  maxBytes: number,
): { value: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { value, truncated: false };
  }

  let result = "";
  let bytes = 0;
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > maxBytes) break;
    result += char;
    bytes += charBytes;
  }

  return { value: result, truncated: true };
}
