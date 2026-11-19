/**
 * 项目级人体引用解析（v2.1-L1）。
 *
 * 项目 .warpcode/assembly.jsonc 在 L1 有两种形态，需要共存一个迁移窗口：
 * - 新形态：{ "body": "name@version" }，只存引用，真正的装配在全局人体库；
 * - 旧形态（v2.0）：完整的 plugins/meridians/bindings 三段，项目自包含。
 *
 * 本模块只做"识别 + 读取 + 形态判别"的纯逻辑，不决定如何装载——装载策略
 * （引用→body-store 取清单 vs 旧形态直读）留给 loader，避免存储与编排耦合。
 */
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { BodyStore, BodyStoreError } from "./body-store.js";
import type { BodyManifest, BodyReference } from "./body-manifest.js";

export class BodyReferenceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BodyReferenceError";
  }
}

/** 类型守卫：判别 assembly 文本是不是新的人体引用形态。 */
export function isBodyReference(value: unknown): value is BodyReference {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { body?: unknown }).body === "string"
  );
}

/**
 * 解析项目 assembly 文本：
 * - 引用形态：经 body-store 解析出完整 BodyManifest；
 * - 旧形态：返回 null，由调用方走 v2.0 的 parseAssemblyManifest 既有路径。
 *
 * 引用指向的人体不在库中时抛 BodyReferenceError（not_found 来自 BodyStore），
 * 不做隐式回退到默认人体——这是 L1 废除隐式装配的关键纪律。
 */
export function resolveProjectBody(
  text: string,
  sourceLabel: string,
  store: BodyStore,
): { kind: "reference"; manifest: BodyManifest } | { kind: "legacy" } {
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const detail = errors.map((e) => printParseErrorCode(e.error)).join(", ");
    throw new BodyReferenceError("bad_jsonc", `${sourceLabel} JSONC 语法错误：${detail}`);
  }
  if (!isBodyReference(parsed)) {
    return { kind: "legacy" };
  }
  try {
    const manifest = store.readManifest(parsed.body);
    return { kind: "reference", manifest };
  } catch (error) {
    // 统一错误类型：调用方只面对 BodyReferenceError，底层 BodyStore 的 code
    // 经 message 保留（如"不在全局库中"），不泄漏存储层实现细节。
    const message =
      error instanceof BodyStoreError ? error.message : String(error);
    throw new BodyReferenceError(
      error instanceof BodyStoreError ? error.code : "resolve_failed",
      `人体引用 "${parsed.body}" 解析失败：${message}`,
    );
  }
}
