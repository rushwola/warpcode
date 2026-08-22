/**
 * <available_references> prompt 段（v1.2.2）。
 *
 * 设计：
 * - 仅带 description 的 reference 注入（spec §3.7）；无 description 的 reference 仍纳入权限白名单
 *   但不在 prompt 中提示，避免污染上下文
 * - priority=70，介于 overview(60) 与 skills(90) 之间
 * - status=error 的 reference **也不**注入（agent 不应该尝试访问未挂载的 reference）
 * - 路径语法示例：read_file("@<name>/<relpath>") + grep({ scope: "reference:<name>" | "all" })
 */
import type { PromptSection } from "../prompt/types.js";
import type { AttachedReference } from "./types.js";

/**
 * 构造 <available_references> 段。
 *
 * @param refs 已挂载的 reference 列表（status=ready 或 loading 都可以，但 status=error 不注入）
 * @returns 段对象；若无可见 reference 返回 null（由 buildStaticSystemPrompt 跳过）
 */
export function buildAvailableReferencesSection(refs: readonly AttachedReference[]): PromptSection | null {
  const visible = refs.filter(
    (r) =>
      r.description !== null
      && r.description !== undefined
      && r.status !== "loading"
      && (r.status === "ready" || (typeof r.status === "object" && r.status.kind !== "error")),
  );

  if (visible.length === 0) return null;

  const lines: string[] = [];
  lines.push("<available_references>");
  lines.push(
    "The following external references are attached for read-only access.",
  );
  lines.push(
    'Path syntax: read_file("@<name>/<relpath>")  or  grep({ scope: "reference:<name>" | "all" })',
  );
  lines.push("");

  for (const ref of visible) {
    const tag = ref.type === "local" ? "local" : `git @ ${ref.origin?.branch ?? "main"}`;
    lines.push(`${ref.name} (${tag}): ${ref.description}`);
  }

  lines.push("</available_references>");

  return {
    heading: "Available References",
    priority: 70,
    body: lines.join("\n"),
  };
}