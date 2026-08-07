/**
 * v0.13 Skills 模块的统一导出入口。
 *
 * 上层模块通过这个文件使用技能能力，不需要了解 registry、project、bundled
 * 等内部目录结构。这样以后调整 Skills 内部文件组织时，可以保持调用方 import 稳定。
 */

/** 技能注册表：管理技能定义，以及当前技能的加载和卸载。 */
export { SkillRegistry } from "./registry.js";

/** Skills 领域类型：定义、活跃快照、列表快照和来源。 */
export type {
  ActiveSkill,
  SkillDefinition,
  SkillListEntry,
  SkillSource,
} from "./types.js";

/** 技能正文大小限制和安全名称规则，供加载器与测试复用。 */
export { MAX_SKILL_BODY_BYTES, SKILL_NAME_PATTERN } from "./types.js";

/** 扫描并解析项目根目录下 `.warpcode/skills/<name>/SKILL.md`。 */
export { discoverProjectSkills } from "./project/discover.js";

/** Project Skill 发现结果：合法技能定义和不阻塞启动的警告列表。 */
export type { ProjectSkillDiscoveryResult } from "./project/discover.js";

/**
 * v0.20 Skill Package 附属资源清单类型与大小常量。
 * manifest 由 discover 阶段构建、挂到 SkillDefinition/ActiveSkill，作为 priority=300 段的
 * 资源索引；正文不设独立工具，模型按需用 read_file 读取（路径在 prompt 中以完整 workspace
 * 相对路径展示）。
 */
export type {
  SkillManifest,
  SkillResourceEntry,
  SkillResourceKind,
} from "./project/manifest.js";

export {
  MAX_RESOURCE_FILE_BYTES,
  MAX_SKILL_PACKAGE_BYTES,
  MAX_RESOURCES_PER_SKILL,
  RESOURCE_TOP_DIRS,
} from "./project/manifest.js";

/** 把 Warpcode 随程序发布的四个内置技能注册到指定注册表。 */
export { registerAllBundledSkills } from "./bundled/registry.js";
