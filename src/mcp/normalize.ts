/**
 * Server name 规范化与冲突消解（spec §4.4）。
 *
 * `.mcp.json` 的 key 是其它工具生成的任意字符串，可能含空格/点/路径字符；Warpcode
 * 把它压成 `[a-zA-Z0-9_-]` 用作工具名前缀（`mcp__<prefix>__<tool>`），防止工具名
 * 注入或非法字符。两个 server 规范化后撞名时，后者追加 `_2`/`_3` 后缀并 warn。
 */

/** 把任意 server id 规范化为工具前缀安全字符。 */
export function normalizeServerName(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  // 工具名不能以数字/连字符开头会更稳妥，但 MCP 约定只要求字符集；前缀固定以
  // mcp__ 开头，所以这里保留原首字符，仅做空保护。
  return cleaned.length > 0 ? cleaned : "server";
}

/**
 * 在已占用前缀集合里为 server 分配唯一前缀。
 *
 * @param id server 原始 id
 * @param taken 已被其它 server 占用的规范化前缀集合（会被就地补充新分配的前缀）
 * @returns 分配到的唯一前缀
 */
export function allocateUniquePrefix(id: string, taken: Set<string>): string {
  const base = normalizeServerName(id);
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  // 撞名：追加 _2、_3... 直到找到空位。
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base}_${suffix}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}
