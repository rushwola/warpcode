import { describe, expect, it } from "vitest";
import { parseProjectSkill } from "../src/memory/skills/project/frontmatter.js";

describe("project skill frontmatter", () => {
  it("parses supported metadata", () => {
    expect(parseProjectSkill(`---\ndescription: Review this project\nwhen-to-use: During review\nuser-invocable: false\n---\n# Rules\n\nBe strict.`)).toEqual({
      description: "Review this project",
      whenToUse: "During review",
      userInvocable: false,
      body: "# Rules\n\nBe strict.",
    });
  });

  it("falls back to the first body heading and defaults user-invocable", () => {
    const result = parseProjectSkill(`---\n---\n# Project Rules\n\nDo the thing.`);
    expect(result.description).toBe("Project Rules");
    expect(result.userInvocable).toBe(true);
  });

  it("rejects invalid booleans and empty bodies", () => {
    expect(() => parseProjectSkill(`---\nuser-invocable: yes\n---\nRules`)).toThrow("true or false");
    expect(() => parseProjectSkill(`---\ndescription: Empty\n---\n`)).toThrow("must not be empty");
  });
});
