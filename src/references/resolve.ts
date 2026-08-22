/**
 * @-路径语法解析（v1.2.2）。
 *
 * 设计原则：
 * - @<ref>/ 必填前缀，避免与 workspace 路径冲突（workspace 可能有同名目录）
 * - 不 fallback 到 workspace：找不到 reference 名直接报错（让 agent 立刻知道拼错了）
 * - 支持 path 里继续含 /：@sdk/src/auth.ts 合法
 *
 * 失败形态：返回 `kind: "invalid"` 含 reason，由调用方决定怎么向用户呈现（一般是抛
 * WorkspacePathError）；本函数不抛，便于测试与上层逻辑（PermissionGate 等）按值判断。
 */

/**
 * 解析后的路径形态。
 *
 * - workspace：不是 reference 路径，走 workspace 解析
 * - reference：命中已挂载 reference
 * - invalid：@-语法不合法或找不到 reference 名
 */
export type ParsedPath =
  | { kind: "workspace"; relPath: string }
  | { kind: "reference"; refName: string; relPath: string }
  | { kind: "invalid"; reason: string };

/**
 * 解析工具输入路径。
 *
 * @param input 工具传入的 path 字段（如 "@sdk/src/auth.ts"）
 * @param knownRefs 已挂载 reference 名字集合（来自 ReferenceService.getAttached()）
 * @returns 解析结果
 *
 * @example
 * parseReferencePath("@sdk/src/auth.ts", new Set(["sdk"]))
 *   → { kind: "reference", refName: "sdk", relPath: "src/auth.ts" }
 * parseReferencePath("src/auth.ts", new Set(["sdk"]))
 *   → { kind: "workspace", relPath: "src/auth.ts" }
 * parseReferencePath("@unknown/x", new Set(["sdk"]))
 *   → { kind: "invalid", reason: "unknown reference \"unknown\"; check references array in warpcode.jsonc" }
 */
export function parseReferencePath(input: string, knownRefs: ReadonlySet<string>): ParsedPath {
  if (!input.startsWith("@")) {
    return { kind: "workspace", relPath: input };
  }

  const slash = input.indexOf("/");
  if (slash === -1) {
    return {
      kind: "invalid",
      reason: `reference path "${input}" must include a subpath after @<name>/ (e.g. "@sdk/src/auth.ts")`,
    };
  }

  const refName = input.slice(1, slash);
  if (refName === "") {
    return { kind: "invalid", reason: "reference name after @ is empty" };
  }

  const relPath = input.slice(slash + 1);
  if (relPath === "") {
    return { kind: "invalid", reason: `reference path "${input}" must include a subpath after @<name>/` };
  }

  if (!knownRefs.has(refName)) {
    return {
      kind: "invalid",
      reason: `unknown reference "${refName}"; check the "references" array in warpcode.jsonc`,
    };
  }

  return { kind: "reference", refName, relPath };
}

/**
 * 反向：从 attach 表里按 absDir 反查 reference 名字。
 *
 * 用于 PermissionGate.classifyPath()——工具已经把 input 解析成绝对路径后，问
 * "这个绝对路径落在哪个 reference 里？" 返回 null 表示不是 reference 路径。
 *
 * 注：为了避免 O(N) 线性扫描时给 hot path 增加开销，本函数实现为对 callers
 * 暴露 `classifyAbsPath(refs, absDir)`，由 ReferenceService 提供 Map 索引。
 */
export function classifyAbsPath(
  refs: ReadonlyMap<string, string>, // absDir → name
  absDir: string,
): string | null {
  // exact match
  const exact = refs.get(absDir);
  if (exact !== undefined) return exact;

  // containment match: absDir 落在某个 reference absDir 下
  for (const [refAbs, name] of refs) {
    if (refAbs === "") continue; // 跳过物化失败的 reference
    if (absDir.startsWith(refAbs + "/")) return name;
  }
  return null;
}

/**
 * 解析工具的 scope 字段（v1.2.2 跨根 list_files / glob / grep）。
 *
 * scope 是工具输入的独立字段（与 path 不冲突）：
 * - "workspace"（或缺省）→ 只搜 workspace
 * - "all" → workspace + 所有已 attach reference
 * - "reference:<name>" → 只搜指定 reference（name 必须在 knownRefs 里）
 *
 * 与 parseReferencePath 不同的是：本函数处理"枚举根"语义，路径形态用 path/scope 字段
 * 单独管——list_files(".", scope="reference:sdk") 列 sdk 根目录；grep("login", scope="all")
 * 跨所有根搜 "login"。把两个字段分开，模型表达"跨根 vs 限定子路径"更清晰。
 *
 * 错误形态：返回 invalid kind，由调用方转 WarpcodeError 抛给模型。
 */
export type ParsedScope =
  | { kind: "workspace" }
  | { kind: "all" }
  | { kind: "reference"; refName: string }
  | { kind: "invalid"; reason: string };

const REFERENCE_SCOPE_PREFIX = "reference:";

export function parseScope(
  input: string | undefined,
  knownRefs: ReadonlyMap<string, string>, // name → absDir（任意非空 Map 即可，absDir 不参与解析）
): ParsedScope {
  if (input === undefined || input === "" || input === "workspace") {
    return { kind: "workspace" };
  }

  if (input === "all") {
    return { kind: "all" };
  }

  if (input.startsWith(REFERENCE_SCOPE_PREFIX)) {
    const refName = input.slice(REFERENCE_SCOPE_PREFIX.length);
    if (refName === "") {
      return {
        kind: "invalid",
        reason: `scope "reference:" must include a reference name (e.g. "reference:sdk")`,
      };
    }
    if (!knownRefs.has(refName)) {
      return {
        kind: "invalid",
        reason: `scope references unknown reference "${refName}"; check the "references" array in warpcode.jsonc`,
      };
    }
    return { kind: "reference", refName };
  }

  return {
    kind: "invalid",
    reason: `scope must be "workspace", "all", or "reference:<name>"; got "${input}"`,
  };
}