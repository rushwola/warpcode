import { describe, expect, it } from "vitest";

import {
  validateMemoryType,
  validateSlug,
} from "../src/memory/episodic/slug-validator.js";

describe("memory slug validation", () => {
  it("accepts valid kebab-case slugs", () => {
    expect(validateSlug("testing-preference")).toBe("testing-preference");
    expect(validateSlug("user-role-2")).toBe("user-role-2");
  });

  it.each(["", "../evil", "foo/bar", "foo\\bar", "foo bar", "Foo", "foo--bar", ".hidden"])(
    "rejects unsafe slug %s",
    (slug) => {
      expect(() => validateSlug(slug)).toThrow();
    },
  );

  it("rejects slugs longer than 100 characters", () => {
    expect(() => validateSlug("a".repeat(101))).toThrow(/100/);
  });
});

describe("memory type validation", () => {
  it.each(["user", "feedback", "project", "reference"])(
    "accepts %s",
    (type) => {
      expect(validateMemoryType(type)).toBe(type);
    },
  );

  it.each(["", "random", "team", 42, null])("rejects %s", (type) => {
    expect(() => validateMemoryType(type)).toThrow();
  });
});
