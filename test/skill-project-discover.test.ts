import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverProjectSkills } from "../src/memory/skills/project/discover.js";
import { SkillRegistry } from "../src/memory/skills/registry.js";

const roots: string[] = [];
async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "loopforge-skill-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("discoverProjectSkills", () => {
  it("returns an empty result when the directory does not exist", async () => {
    expect(await discoverProjectSkills(await workspace())).toEqual({ skills: [], warnings: [] });
  });

  it("loads valid skills and skips malformed siblings", async () => {
    const root = await workspace();
    const valid = join(root, ".loopforge", "skills", "my-rules");
    const broken = join(root, ".loopforge", "skills", "broken");
    await mkdir(valid, { recursive: true });
    await mkdir(broken, { recursive: true });
    await writeFile(join(valid, "SKILL.md"), `---\ndescription: Team rules\n---\n${"界".repeat(6000)}`);
    await writeFile(join(broken, "SKILL.md"), "not frontmatter");

    const result = await discoverProjectSkills(root);
    expect(result.skills).toHaveLength(1);
    expect(result.warnings).toHaveLength(1);

    const registry = new SkillRegistry();
    registry.register(result.skills[0]);
    const active = await registry.load("my-rules");
    expect(active.truncated).toBe(true);
    expect(Buffer.byteLength(active.body, "utf8")).toBeLessThanOrEqual(16_000);
  });

  it("skips a symlinked skill file with a warning", async () => {
    const root = await workspace();
    const directory = join(root, ".loopforge", "skills", "linked");
    const outside = join(root, "outside.md");
    await mkdir(directory, { recursive: true });
    await writeFile(outside, "---\ndescription: linked\n---\nbody");
    await symlink(outside, join(directory, "SKILL.md"));

    const result = await discoverProjectSkills(root);
    expect(result.skills).toEqual([]);
    expect(result.warnings[0]).toContain("not a safe regular file");
  });
});
