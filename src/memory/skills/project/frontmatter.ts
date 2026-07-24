import { parseFrontmatter } from "../../episodic/frontmatter.js";

export interface ParsedProjectSkill {
  description: string;
  whenToUse?: string;
  userInvocable: boolean;
  body: string;
}

/**
 * 解析 Project SKILL.md 的最小 frontmatter。
 *
 * 当前只支持扁平字段；故意不接受 YAML 的隐式布尔或复杂类型，避免一个简单的
 * 技能元数据格式引入完整 YAML 解释器及其额外语义。
 */
export function parseProjectSkill(raw: string): ParsedProjectSkill {
  // episodic 的通用解析器要求开闭分隔线之间至少出现一个换行位置；
  // Project Skill 允许完全空的 frontmatter，以便 description 从正文首行回退。
  const normalized = raw.startsWith("---\n---\n")
    ? raw.replace("---\n---\n", "---\n\n---\n")
    : raw;
  const parsed = parseFrontmatter(normalized);
  if (!parsed) {
    throw new Error("SKILL.md must start with valid frontmatter.");
  }

  const body = parsed.content.trim();
  if (!body) {
    throw new Error("SKILL.md body must not be empty.");
  }

  const description = parsed.attrs.description?.trim() || extractDescription(body);
  if (!description) {
    throw new Error("SKILL.md description is required.");
  }

  const whenToUse = parsed.attrs["when-to-use"]?.trim() || undefined;
  const userInvocable = parseBoolean(
    parsed.attrs["user-invocable"],
    "user-invocable",
  );

  return { description, whenToUse, userInvocable, body };
}

function parseBoolean(value: string | undefined, field: string): boolean {
  if (value === undefined || value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${field} must be true or false.`);
}

function extractDescription(body: string): string {
  for (const line of body.split("\n")) {
    const text = line.trim().replace(/^#{1,6}\s+/, "").trim();
    if (text) return text;
  }
  return "";
}
