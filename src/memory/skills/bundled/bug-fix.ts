import type { SkillDefinition } from "../types.js";

/** 内置缺陷修复技能：以可复现证据和根因为中心，避免只处理表面症状。 */
export const bugFixSkill: Omit<SkillDefinition, "source"> = {
  name: "bug-fix",
  description: "Diagnose a reproducible root cause and implement a focused fix.",
  whenToUse: "When the user reports incorrect behavior, a failing test, or an unexplained error.",
  userInvocable: true,
  async getPrompt() {
    return BUG_FIX_PROMPT;
  },
};

const BUG_FIX_PROMPT = `# Bug Fix Guidelines

## Workflow

1. Restate the observed failure and gather the exact input, state, logs, or failing test needed to reproduce it.
2. Trace the execution path and identify the first point where actual behavior diverges from the contract.
3. Form a concrete root-cause hypothesis and test it before editing.
4. Apply the smallest fix at the correct abstraction boundary; do not mask the symptom downstream.
5. Add or strengthen a regression test, then run focused and broader verification.

Preserve unrelated behavior and existing error semantics. If the report cannot be reproduced, explain what evidence is missing instead of guessing. Finish with the root cause, the focused change, and the verification results.`;
