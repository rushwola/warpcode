import { describe, expect, it } from "vitest";
import { SkillRegistry } from "../src/memory/skills/registry.js";

describe("SkillRegistry", () => {
  it("registers, loads, lists, and unloads skills", async () => {
    const registry = new SkillRegistry();
    registry.registerBundled({
      name: "code-review",
      description: "Review code",
      userInvocable: true,
      async getPrompt() { return "FULL REVIEW BODY"; },
    });

    expect(registry.list()).toEqual([
      expect.objectContaining({ name: "code-review", active: false }),
    ]);
    await expect(registry.load("code-review")).resolves.toEqual(
      expect.objectContaining({ body: "FULL REVIEW BODY", truncated: false }),
    );
    expect(registry.list()[0].active).toBe(true);
    expect(registry.unload()?.name).toBe("code-review");
    expect(registry.getActive()).toBeNull();
  });

  it("lets a project skill override a built-in with the same name", async () => {
    const registry = new SkillRegistry();
    registry.registerBundled({
      name: "code-review",
      description: "built in",
      userInvocable: true,
      async getPrompt() { return "built-in body"; },
    });
    registry.register({
      name: "code-review",
      description: "project",
      userInvocable: true,
      source: "project",
      async getPrompt() { return "project body"; },
    });

    expect(registry.list()[0].source).toBe("project");
    expect((await registry.load("code-review")).body).toBe("project body");
  });

  it("keeps the previous active skill when a new prompt fails", async () => {
    const registry = new SkillRegistry();
    registry.registerBundled({
      name: "working",
      description: "works",
      userInvocable: true,
      async getPrompt() { return "working body"; },
    });
    registry.registerBundled({
      name: "broken",
      description: "breaks",
      userInvocable: true,
      async getPrompt() { throw new Error("boom"); },
    });
    await registry.load("working");

    await expect(registry.load("broken")).rejects.toThrow("boom");
    expect(registry.getActive()?.name).toBe("working");
  });
});
