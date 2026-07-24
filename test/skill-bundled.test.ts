import { describe, expect, it } from "vitest";
import { SkillRegistry } from "../src/memory/skills/registry.js";
import { registerAllBundledSkills } from "../src/memory/skills/bundled/registry.js";
import { MAX_SKILL_BODY_BYTES } from "../src/memory/skills/types.js";

describe("bundled skills", () => {
  it("registers the four v0.13 bundled skills with non-empty prompts", async () => {
    const registry = new SkillRegistry();
    registerAllBundledSkills(registry);

    expect(registry.list().map((skill) => skill.name)).toEqual([
      "bug-fix",
      "code-review",
      "refactor",
      "test-writer",
    ]);

    for (const entry of registry.list()) {
      expect(entry.description.length).toBeGreaterThan(0);
      expect(entry.whenToUse?.length).toBeGreaterThan(0);
      const active = await registry.load(entry.name);
      expect(active.body.length).toBeGreaterThan(100);
      expect(Buffer.byteLength(active.body, "utf8")).toBeLessThanOrEqual(MAX_SKILL_BODY_BYTES);
    }
  });
});
