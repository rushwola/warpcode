import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { SkillDefinition } from "../types.js";
import type { SkillManifest } from "./manifest.js";
import { parseProjectSkill } from "./frontmatter.js";
import {
  assertSafeSkillEntry,
  assertSafeSkillsRoot,
  isValidSkillName,
  scanSkillResources,
} from "./validate.js";

/**
 * 一次 Project Skill 扫描的结构化结果。
 *
 * skills 只包含已经通过目录、文件和 frontmatter 校验的技能定义；warnings 保存
 * 单个技能的非致命错误。Bootstrap 可以展示警告，同时继续注册其他合法技能。
 */
export interface ProjectSkillDiscoveryResult {
  /** 可以安全注册到 SkillRegistry 的项目技能。 */
  skills: SkillDefinition[];
  /** 被跳过技能的可读原因；这些错误不会阻止 Warpcode 启动。 */
  warnings: string[];
}

/**
 * 扫描项目根目录下的 `.warpcode/skills/<name>/SKILL.md`。
 *
 * 发现流程分为两级错误处理：
 *
 * 1. 根路径错误：`.warpcode` 或 `skills` 是符号链接/普通文件时直接抛错。
 *    这说明整个扫描边界不可信，由 bootstrap 捕获后降级为 bundled-only。
 * 2. 单个技能错误：某个技能缺少 SKILL.md、使用符号链接或 frontmatter 非法时，
 *    只把原因加入 warnings 并继续扫描，不让一份坏文件拖垮其他团队技能。
 *
 * v0.13 只扫描当前 workspace，不向父目录或 `~/.warpcode/skills/` 级联，
 * 保证技能来源和覆盖关系简单、可预测。
 *
 * @param workspaceRoot - 当前工作区根目录的绝对路径
 * @returns 合法技能定义和非致命警告
 */
export async function discoverProjectSkills(
  workspaceRoot: string,
): Promise<ProjectSkillDiscoveryResult> {
  // 所有 Project Skill 都必须位于这个固定目录；技能名只用于拼接下一层目录。
  const skillsRoot = join(workspaceRoot, ".warpcode", "skills");

  // 在 readdir 前检查根路径链，防止 `.warpcode` 或 `skills` 通过 symlink
  // 把扫描重定向到 workspace 外部。目录不存在属于正常情况，不会在这里报错。
  await assertSafeSkillsRoot(workspaceRoot);

  let entries: import("node:fs").Dirent<string>[];
  try {
    // withFileTypes=true 直接取得 Dirent，后续可先过滤非目录项，避免对每个条目额外 stat。
    entries = await readdir(skillsRoot, { withFileTypes: true, encoding: "utf8" });
  } catch (error) {
    // 用户尚未创建 `.warpcode/skills/` 是最常见的正常情况，应返回空目录而不是警告。
    if (isNotFoundError(error)) return { skills: [], warnings: [] };

    // 权限错误、I/O 错误等无法安全降级为“没有技能”，交给 bootstrap 统一记录根级警告。
    throw error;
  }

  const skills: SkillDefinition[] = [];
  const warnings: string[] = [];

  for (const entry of entries) {
    // Project Skill 必须是一级子目录，并使用安全的 kebab-case 名称。
    // 普通文件、隐藏辅助文件和非法目录名直接忽略，因为它们不属于支持的技能格式。
    if (!entry.isDirectory() || !isValidSkillName(entry.name)) continue;

    const directory = join(skillsRoot, entry.name);
    const path = join(directory, "SKILL.md");

    try {
      // readdir 的 Dirent 只能说明扫描瞬间看到的是目录。这里继续用 lstat 校验目录和
      // SKILL.md，既拒绝 symlink，也减小扫描后路径被替换造成的边界风险。
      await assertSafeSkillEntry(directory, path);

      // 启动阶段读取并解析一次完整文件。解析器只支持 v0.13 规定的扁平 frontmatter，
      // 负责 description fallback、when-to-use 和 user-invocable 布尔值校验。
      const rawSkillMd = await readFile(path, "utf8");
      const parsed = parseProjectSkill(rawSkillMd);

      // v0.20：扫描附属资源构建 manifest。SKILL.md 字节数计入整包 256KB 上限，
      // 保证 manifest 与 SKILL.md 共享同一个包大小预算。缺失目录/非法资源只 warn，不阻断技能。
      const skillMdBytes = Buffer.byteLength(rawSkillMd, "utf8");
      const { entries, warnings: resourceWarnings } = await scanSkillResources(
        directory,
        entry.name,
        skillMdBytes,
      );
      warnings.push(...resourceWarnings);
      const manifest: SkillManifest | undefined =
        entries.length > 0 ? { skillName: entry.name, resources: entries } : undefined;

      skills.push({
        // 目录名是技能身份的唯一真相来源，frontmatter 不允许重新定义 name，
        // 避免目录路径、CLI 名称和注册表 key 彼此不一致。
        name: entry.name,
        description: parsed.description,
        whenToUse: parsed.whenToUse,
        userInvocable: parsed.userInvocable,
        source: "project",
        manifest,
        async getPrompt() {
          // 启动时已经读取并校验；闭包保存正文，激活时不再访问可能漂移的文件。
          // 这样同一 runtime 内 `/skill list` 展示的元数据和真正激活的正文来自同一快照，
          // 也避免每次加载技能都重新进行文件 I/O。16KB 限制由 SkillRegistry.load() 统一执行。
          return parsed.body;
        },
      });
    } catch (error) {
      // 单个技能损坏不应阻止其他技能加载。保留技能名和标准化错误文本，
      // bootstrap 会输出这些警告，用户可以定位并修复对应目录。
      warnings.push(`[skills] Skipped ${entry.name}: ${normalizeError(error)}`);
    }
  }

  return { skills, warnings };
}

/**
 * 判断 Node.js 文件系统错误是否为“路径不存在”。
 *
 * catch 值在 TypeScript 中是 unknown，因此先逐层收窄，不能直接读取 error.code。
 */
function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** 把任意 catch 值转换为稳定、可展示的警告文本。 */
function normalizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
