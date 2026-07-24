import type { SkillRegistry } from "../registry.js";
import { bugFixSkill } from "./bug-fix.js";
import { codeReviewSkill } from "./code-review.js";
import { refactorSkill } from "./refactor.js";
import { testWriterSkill } from "./test-writer.js";

/** 注册所有随 LoopForge 发布的代码 agent 技能。 */
export function registerAllBundledSkills(registry: SkillRegistry): void {
  registry.registerBundled(codeReviewSkill);
  registry.registerBundled(testWriterSkill);
  registry.registerBundled(refactorSkill);
  registry.registerBundled(bugFixSkill);
}
