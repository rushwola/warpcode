import { describe, expect, it } from "vitest";
import { createSkillTool } from "../src/tools/skill-tool.js";
import { SkillRegistry } from "../src/memory/skills/registry.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { PermissionGate } from "../src/permissions/gate.js";
import type { ToolExecutionContext } from "../src/tools/types.js";

function setup() {
  const skills = new SkillRegistry();
  skills.registerBundled({
    name: "review",
    description: "Review code",
    userInvocable: true,
    async getPrompt() { return "Review body"; },
  });
  const tools = new ToolRegistry();
  tools.register(createSkillTool(skills));
  const executor = new ToolExecutor(tools, new PermissionGate({ mode: "default", rules: [] }));
  return { skills, executor };
}

const businessContext = { workspace: {} as never, readTracker: {} as never };

describe("skill tool", () => {
  it("requires confirmation and loads after approval", async () => {
    const { skills, executor } = setup();
    let requested = false;
    const context: ToolExecutionContext = {
      businessContext,
      async requestPermission() {
        requested = true;
        return { status: "approved" };
      },
    };
    const result = await executor.execute({ type: "tool_call", id: "1", name: "skill", input: { name: "review" } }, context);
    expect(requested).toBe(true);
    expect(result.isError).not.toBe(true);
    expect(result.metadata).toEqual({ kind: "skill_loaded", name: "review" });
    expect(skills.getActive()?.name).toBe("review");
  });

  it("does not change state when the user rejects", async () => {
    const { skills, executor } = setup();
    const result = await executor.execute(
      { type: "tool_call", id: "2", name: "skill", input: { name: "review" } },
      { businessContext, async requestPermission() { return { status: "rejected" }; } },
    );
    expect(result.isError).toBe(true);
    expect(skills.getActive()).toBeNull();
  });

  it("returns an error for an unknown skill without prompting", async () => {
    const { executor } = setup();
    let requested = false;
    const result = await executor.execute(
      { type: "tool_call", id: "3", name: "skill", input: { name: "missing" } },
      { businessContext, async requestPermission() { requested = true; return { status: "approved" }; } },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Skill not found");
    expect(requested).toBe(false);
  });
});
