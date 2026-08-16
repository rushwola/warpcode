/**
 * MCP 专用环境变量插值。
 *
 * 统一语法：MCP env/headers（无论来自 warpcode.jsonc 还是 .mcp.json）统一推荐
 * `${env:VAR}`（生态标准、与 POSIX shell 一致）；旧的 `{env:VAR}` 向后兼容继续识别。
 * 这里用一个正则同时匹配两种写法，与 provider 用的 interpolation.ts 保持同一正则、
 * 同一语义（区别只在于：MCP 的 env/headers 是扁平字符串 map，不递归嵌套对象/数组）。
 *
 * 安全/语义约定：
 * - 只对字符串值做替换，结果是纯字面值，不再二次解析；
 * - 环境变量缺失时替换为空串并产生一条 warning（不抛错），让启动继续；
 * - MCP 的 env/headers 是扁平字符串 map，无需嵌套对象/数组递归。
 */

/** 一条插值替换产生的告警。 */
export type McpInterpolationWarning = {
  /** 触发插值的字段路径，如 `mcp.servers.github.env.GITHUB_TOKEN`。 */
  path: string;
  message: string;
};

/** 同时匹配 `${env:VAR}`（推荐）和 `{env:VAR}`（旧语法，向后兼容）。 */
const PLACEHOLDER_RE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * 对一个扁平字符串 map 做 MCP 环境变量插值。
 *
 * @param map  server env 或 http headers（会被浅拷贝，不改原对象）
 * @param basePath 配置路径前缀，用于 warning 定位
 * @returns 替换后的字符串 map + 告警列表
 */
export function interpolateMcpStrings(
  map: Record<string, string>,
  basePath: string,
): { value: Record<string, string>; warnings: McpInterpolationWarning[] } {
  const warnings: McpInterpolationWarning[] = [];
  const value: Record<string, string> = {};

  for (const [key, raw] of Object.entries(map)) {
    const path = `${basePath}.${key}`;
    value[key] = raw.replace(PLACEHOLDER_RE, (match, dollarVar, braceVar) => {
      const varName = dollarVar ?? braceVar;
      const resolved = process.env[varName];
      if (resolved === undefined || resolved === "") {
        warnings.push({
          path,
          message: `environment variable "${varName}" referenced by ${path} is not set, replaced with empty string`,
        });
        return "";
      }
      return resolved;
    });
  }

  return { value, warnings };
}
