import type { SkillDefinition } from "../types.js";

/** 内置代码审查技能：强调只报告由当前变更引入且可复现的问题。 */
export const codeReviewSkill: Omit<SkillDefinition, "source"> = {
  name: "code-review",
  description: "Review code changes for correctness, security, and maintainability.",
  whenToUse: "When the user asks for a code review, PR review, or bug hunt in a diff.",
  userInvocable: true,
  async getPrompt() {
    return CODE_REVIEW_PROMPT;
  },
};

const CODE_REVIEW_PROMPT = `# Code Review Guidelines

## Workflow

1. Understand the requested change and inspect the relevant diff before judging it.
2. Review changed code and the minimum surrounding context needed to prove behavior.
3. Prefer concrete correctness, security, data-loss, compatibility, or regression findings.
4. Verify each finding against existing callers, tests, and project conventions.
5. Do not report style preferences, speculative concerns, or pre-existing issues as defects.

## Finding requirements

For every finding include:
- severity and a concise title;
- the smallest relevant file and line range;
- a concrete input or state that triggers the failure;
- the observable consequence and a focused remediation direction.

If no actionable issue survives verification, say so explicitly and mention any remaining test gap. Rank findings by severity before the summary.`;
