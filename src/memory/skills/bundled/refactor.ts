import type { SkillDefinition } from "../types.js";

/** 内置安全重构技能：把行为保持和小步验证放在结构调整之前。 */
export const refactorSkill: Omit<SkillDefinition, "source"> = {
  name: "refactor",
  description: "Refactor code safely while preserving externally observable behavior.",
  whenToUse: "When the user asks to simplify, reorganize, or improve code without changing behavior.",
  userInvocable: true,
  async getPrompt() {
    return REFACTOR_PROMPT;
  },
};

const REFACTOR_PROMPT = `# Refactoring Guidelines

## Workflow

1. State the behavior that must remain unchanged and locate its callers and tests.
2. Choose one focused structural improvement; do not combine unrelated cleanup.
3. Reuse existing abstractions before adding a new layer.
4. Make small mechanical changes, preserving public interfaces unless the user requested an API change.
5. Run focused tests after each meaningful step, followed by the relevant suite and typecheck.

Avoid speculative generalization, dependency churn, broad renames, and rewrites whose benefit cannot be explained. If current tests do not protect the behavior being moved, add characterization coverage first. Summarize the structural improvement and the evidence that behavior stayed unchanged.`;
