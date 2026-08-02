/**
 * 比较两个 semver-like 版本号：a >= b 返回 true。
 *
 * 用在 doctor/preflight 的 Node 版本检查；不支持 prerelease 后缀（Node 版本不会有）。
 */
export function versionAtLeast(a: string, b: string): boolean {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return true;
}
