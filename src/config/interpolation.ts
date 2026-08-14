/**
 * 受限 `{env:VAR}` 插值。
 *
 * Provider 配置的 request.headers / request.body 里允许写 `{env:VAR}`，在加载期
 * 一次性替换成环境变量字面值。例如自建网关需要 `X-Org: "{env:ORG_ID}"`。
 *
 * 安全边界：
 * - 插值只对白名单字段路径生效（request.headers.* / request.body.*），不对任意
 *   配置字符串做通用插值，避免 baseURL 等字段被注入意外内容。
 * - 环境变量缺失时替换为空串并产生一条 warning（不抛错），让启动继续，
 *   请求真正发出时由上游返回 4xx，错误更可定位。
 * - 插值结果是纯字面值，后续不再二次解析。
 */

/** 一条插值替换产生的告警。 */
export type InterpolationWarning = {
  /** 触发插值的配置路径，如 "providers.internal.request.headers.X-Org"。 */
  path: string;
  message: string;
};

const PLACEHOLDER_RE = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * 对一个对象里的所有字符串值做 {env:VAR} 替换。
 *
 * @param obj 要处理的 headers / body 对象（会被浅拷贝，不改原对象）
 * @param basePath 配置路径前缀，用于 warning 定位
 * @returns 替换后的对象 + 告警列表
 */
export function interpolateEnvVars(
  obj: Record<string, unknown>,
  basePath: string,
): { value: Record<string, unknown>; warnings: InterpolationWarning[] } {
  const warnings: InterpolationWarning[] = [];
  const value: Record<string, unknown> = {};

  for (const [key, raw] of Object.entries(obj)) {
    value[key] = interpolateValue(raw, `${basePath}.${key}`, warnings);
  }

  return { value, warnings };
}

function interpolateValue(
  raw: unknown,
  path: string,
  warnings: InterpolationWarning[],
): unknown {
  if (typeof raw === "string") {
    return raw.replace(PLACEHOLDER_RE, (match, varName: string) => {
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

  // body 允许嵌套对象/数组，递归处理；headers 一般是扁平字符串 map。
  if (Array.isArray(raw)) {
    return raw.map((item, i) => interpolateValue(item, `${path}[${i}]`, warnings));
  }
  if (raw && typeof raw === "object") {
    const nested: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      nested[k] = interpolateValue(v, `${path}.${k}`, warnings);
    }
    return nested;
  }

  // number / boolean / null 原样返回
  return raw;
}
