import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { discoverProjectSkills } from "../../src/memory/skills/project/discover.js";
import { SkillRegistry } from "../../src/memory/skills/registry.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { createSkillTool } from "../../src/tools/skill-tool.js";
import { createWorkspace } from "../../src/workspace/workspace.js";
import { buildStaticSystemPrompt } from "../../src/prompt/system-prompt.js";

const roots: string[] = [];
async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "warpcode-pkg-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe("skill package integration", () => {
  it("manifest indexes resources as full workspace paths for read_file", async () => {
    const root = await workspace();
    const skillDir = join(root, ".warpcode", "skills", "security-review");
    await mkdir(join(skillDir, "references"), { recursive: true });
    await mkdir(join(skillDir, "scripts"), { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\ndescription: Security review\n---\n# Security review guidance",
    );
    await writeFile(join(skillDir, "references", "owasp.md"), "# OWASP Top 10\n\ninjection and XSS");
    await writeFile(join(skillDir, "scripts", "check.sh"), "#!/bin/bash\necho checking");

    // 1. discover 构建 manifest（按 path 排序）
    const discovered = await discoverProjectSkills(root);
    expect(discovered.skills).toHaveLength(1);
    const skill = discovered.skills[0];
    expect(skill.manifest?.resources.map((r) => r.path)).toEqual([
      "references/owasp.md",
      "scripts/check.sh",
    ]);

    // 2. registry 注册 + load 把 manifest 复制进活跃快照
    const registry = new SkillRegistry();
    registry.register(skill);
    const active = await registry.load("security-review");
    expect(active.manifest?.resources).toHaveLength(2);
    expect(registry.list()[0].resourceCount).toBe(2);

    // 3. priority=300 段列出完整 workspace 相对路径 + read_file 教育 + 脚本不自动执行
    const tools = new ToolRegistry();
    tools.register(createSkillTool(registry));
    const msg = buildStaticSystemPrompt({
      tools,
      workspaceRoot: root,
      projectInstructions: null,
      memory: null,
      skills: registry.list(),
      activeSkill: active,
    });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";
    expect(text).toContain("## Available resources");
    expect(text).toContain(".warpcode/skills/security-review/references/owasp.md");
    expect(text).toContain(".warpcode/skills/security-review/scripts/check.sh");
    expect(text).toContain("read_file");
    expect(text).toContain("NOT executed automatically");

    // 4. priority=90 段标注 "(2 resources)"
    expect(text).toContain("(2 resources)");

    // 5. read_file 经 workspace 层能按清单里的完整路径读到资源正文
    const ws = createWorkspace(root);
    const read = await ws.readFileWithMeta(
      ".warpcode/skills/security-review/references/owasp.md",
    );
    expect(read.content).toContain("injection and XSS");
  });

  it("a v0.13-style skill without resources behaves unchanged", async () => {
    const root = await workspace();
    const skillDir = join(root, ".warpcode", "skills", "plain");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: Plain\n---\n# Plain guidance");

    const discovered = await discoverProjectSkills(root);
    expect(discovered.skills).toHaveLength(1);
    const skill = discovered.skills[0];
    expect(skill.manifest).toBeUndefined();

    const registry = new SkillRegistry();
    registry.register(skill);
    const active = await registry.load("plain");
    expect(active.manifest).toBeUndefined();
    expect(registry.list()[0].resourceCount).toBe(0);

    const tools = new ToolRegistry();
    tools.register(createSkillTool(registry));
    const msg = buildStaticSystemPrompt({
      tools,
      workspaceRoot: root,
      projectInstructions: null,
      memory: null,
      skills: registry.list(),
      activeSkill: active,
    });
    const text = msg.content[0].type === "text" ? msg.content[0].text : "";
    expect(text).not.toContain("## Available resources");
    expect(text).not.toContain("(0 resources)");
  });
});
