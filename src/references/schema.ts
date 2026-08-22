/**
 * reference 配置 schema（v1.2.2）。
 *
 * 从 src/config/schema.ts 迁出——让 references 这一段的 schema 与 service 维护在
 * 同一目录下，便于 PR-3 引入 runtime 层后保持单向依赖（config → references 反向
 * 不被引入，references/service 不需要 import config/schema）。
 *
 * 错误带点分 JSON 路径如 `references[0].field`，与项目其他段一致。
 */
import {
  REFERENCE_NAME_PATTERN,
  type ConfigValidationError,
  type GitReferenceConfig,
  type LocalReferenceConfig,
  type ReferenceConfig,
} from "../config/types.js";

/**
 * reference 单条字段白名单。
 *
 * - name 必填
 * - type 必填（local|git）
 * - description 决定是否注入 <available_references> 段
 * - hidden 预留（schema 接受，运行时忽略）
 * - path 仅 local 有效
 * - url/branch 仅 git 有效（branch 缺省 "main"）
 */
export const REFERENCE_FIELDS = ["name", "type", "description", "hidden", "path", "url", "branch"] as const;

/** 校验 references 数组（v1.2.2）。 */
export function readReferences(value: unknown, errors: ConfigValidationError[]): ReferenceConfig[] | undefined {
  if (!Array.isArray(value)) {
    errors.push({ path: "references", message: "expected an array" });
    return undefined;
  }

  const out: ReferenceConfig[] = [];
  const seenNames = new Set<string>();

  for (let i = 0; i < value.length; i++) {
    const basePath = `references[${i}]`;
    const entry = value[i];
    const ref = readReference(entry, basePath, errors);
    if (!ref) continue;

    if (seenNames.has(ref.name)) {
      errors.push({
        path: `${basePath}.name`,
        message: `duplicate reference name "${ref.name}" (already declared earlier in the references array)`,
      });
      continue;
    }
    seenNames.add(ref.name);
    out.push(ref);
  }

  return out;
}

/** 校验单条 reference；type 决定 path/url 必填校验。 */
function readReference(value: unknown, basePath: string, errors: ConfigValidationError[]): ReferenceConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    errors.push({ path: basePath, message: "expected an object" });
    return undefined;
  }
  const entry = value as Record<string, unknown>;

  rejectUnknownFields(entry, REFERENCE_FIELDS, basePath, errors);

  if (typeof entry.name !== "string" || entry.name.trim() === "") {
    errors.push({ path: `${basePath}.name`, message: "expected a non-empty string" });
    return undefined;
  }
  if (!REFERENCE_NAME_PATTERN.test(entry.name)) {
    errors.push({
      path: `${basePath}.name`,
      message: `reference name must match ${REFERENCE_NAME_PATTERN} (lowercase letters/digits/hyphens, starting with a letter)`,
    });
    return undefined;
  }

  if (entry.type !== "local" && entry.type !== "git") {
    errors.push({
      path: `${basePath}.type`,
      message: `expected "local" or "git", got ${JSON.stringify(entry.type)}`,
    });
    return undefined;
  }

  const description = typeof entry.description === "string" ? entry.description : undefined;
  const hidden = typeof entry.hidden === "boolean" ? entry.hidden : false;

  if (entry.type === "local") {
    if (typeof entry.path !== "string" || entry.path.trim() === "") {
      errors.push({
        path: `${basePath}.path`,
        message: `local reference requires a non-empty "path" (absolute, or relative to workspace root)`,
      });
      return undefined;
    }
    const local: LocalReferenceConfig = {
      name: entry.name,
      type: "local",
      path: entry.path,
      ...(description !== undefined ? { description } : {}),
      ...(hidden ? { hidden } : {}),
    };
    return local;
  }

  // type === "git"
  if (typeof entry.url !== "string" || entry.url.trim() === "") {
    errors.push({
      path: `${basePath}.url`,
      message: `git reference requires a non-empty "url"`,
    });
    return undefined;
  }
  const branch = typeof entry.branch === "string" && entry.branch.trim() !== ""
    ? entry.branch
    : "main";
  const git: GitReferenceConfig = {
    name: entry.name,
    type: "git",
    url: entry.url,
    branch,
    ...(description !== undefined ? { description } : {}),
    ...(hidden ? { hidden } : {}),
  };
  return git;
}

/** schema 严格拒绝未知字段（与 config/schema.ts 同形态，独立实现避免循环依赖）。 */
function rejectUnknownFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  pathPrefix: string,
  errors: ConfigValidationError[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      const location = pathPrefix ? `${pathPrefix}.${key}` : key;
      errors.push({
        path: location,
        message: `unknown field "${key}"${allowed.length ? ` (allowed: ${allowed.join(", ")})` : ""}`,
      });
    }
  }
}