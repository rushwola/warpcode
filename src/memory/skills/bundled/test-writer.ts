import type { SkillDefinition } from "../types.js";

/** 内置测试编写技能：先理解行为契约，再补最小且有价值的覆盖。 */
export const testWriterSkill: Omit<SkillDefinition, "source"> = {
  name: "test-writer",
  description: "Write focused tests for main behavior, edge cases, and regressions.",
  whenToUse: "When the user asks to add tests or improve coverage for existing code.",
  userInvocable: true,
  async getPrompt() {
    return TEST_WRITER_PROMPT;
  },
};

const TEST_WRITER_PROMPT = `# Test Writing Guidelines

## Workflow

1. Read the implementation and nearby tests to learn the public contract and local test idiom.
2. Identify the main success path, meaningful boundaries, failure paths, and the exact regression being protected.
3. Add the smallest test set that distinguishes correct from incorrect behavior.
4. Prefer observable behavior over implementation details; avoid brittle mocks when a real boundary is cheap.
5. Run the narrow test first, then the relevant suite and typecheck.

Use descriptive test names that state the scenario and expected result. Keep setup explicit, clean temporary resources, and do not weaken production behavior merely to make testing easier. Report what was covered and any important case that remains untested.`;
