import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanSkillResources } from "../src/memory/skills/project/validate.js";

const dirs: string[] = [];
async function skillDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "warpcode-scan-"));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("scanSkillResources", () => {
  it("classifies the four resource kinds by top dir", async () => {
    const dir = await skillDir();
    await mkdir(join(dir, "references"), { recursive: true });
    await mkdir(join(dir, "templates"), { recursive: true });
    await mkdir(join(dir, "examples"), { recursive: true });
    await mkdir(join(dir, "scripts"), { recursive: true });
    await writeFile(join(dir, "references", "a.md"), "# A\n");
    await writeFile(join(dir, "templates", "b.md"), "template");
    await writeFile(join(dir, "examples", "c.json"), "{}");
    await writeFile(join(dir, "scripts", "d.sh"), "echo hi");

    const { entries, warnings } = await scanSkillResources(dir, "test", 100);
    expect(warnings).toEqual([]);
    expect(entries).toHaveLength(4);
    const byPath = Object.fromEntries(entries.map((e) => [e.path, e.kind]));
    expect(byPath["references/a.md"]).toBe("reference");
    expect(byPath["templates/b.md"]).toBe("template");
    expect(byPath["examples/c.json"]).toBe("example");
    expect(byPath["scripts/d.sh"]).toBe("script");
  });

  it("recurses into nested subdirectories", async () => {
    const dir = await skillDir();
    await mkdir(join(dir, "references", "sub", "deep"), { recursive: true });
    await writeFile(join(dir, "references", "sub", "deep", "x.md"), "x");
    const { entries } = await scanSkillResources(dir, "test", 0);
    expect(entries.map((e) => e.path)).toEqual(["references/sub/deep/x.md"]);
  });

  it("returns empty entries when no whitelisted dirs exist", async () => {
    const dir = await skillDir();
    await writeFile(join(dir, "SKILL.md"), "body");
    const { entries } = await scanSkillResources(dir, "test", 100);
    expect(entries).toEqual([]);
  });

  it("skips files exceeding the 64KB limit with a warning", async () => {
    const dir = await skillDir();
    await mkdir(join(dir, "references"), { recursive: true });
    await writeFile(join(dir, "references", "big.md"), "x".repeat(70_000));
    const { entries, warnings } = await scanSkillResources(dir, "test", 0);
    expect(entries).toEqual([]);
    expect(warnings.some((w) => w.includes("exceeds") && w.includes("big.md"))).toBe(true);
  });

  it("skips symlinked resource files with a warning", async () => {
    const dir = await skillDir();
    const target = join(dir, "outside.md");
    await writeFile(target, "leaked");
    await mkdir(join(dir, "references"), { recursive: true });
    await symlink(target, join(dir, "references", "leak.md"));
    const { entries, warnings } = await scanSkillResources(dir, "test", 0);
    expect(entries).toEqual([]);
    expect(warnings.some((w) => w.includes("leak.md") && w.includes("symbolic link"))).toBe(true);
  });

  it("warns for top-level misc files but silently ignores non-whitelist dirs", async () => {
    const dir = await skillDir();
    await writeFile(join(dir, "README.md"), "readme");
    await mkdir(join(dir, "docs"), { recursive: true });
    await writeFile(join(dir, "docs", "x.md"), "x");
    const { entries, warnings } = await scanSkillResources(dir, "test", 0);
    expect(entries).toEqual([]);
    expect(warnings.some((w) => w.includes("README.md") && w.includes("not loaded"))).toBe(true);
    // 白名单外的顶层目录静默忽略，不产生提及它的警告
    expect(warnings.some((w) => w.includes("docs"))).toBe(false);
  });

  it("extracts markdown heading as description, falls back to filename", async () => {
    const dir = await skillDir();
    await mkdir(join(dir, "references"), { recursive: true });
    await mkdir(join(dir, "templates"), { recursive: true });
    await writeFile(join(dir, "references", "owasp.md"), "# OWASP Top 10\n\nbody");
    await writeFile(join(dir, "templates", "report.md"), "no heading here");
    const { entries } = await scanSkillResources(dir, "test", 0);
    const byPath = Object.fromEntries(entries.map((e) => [e.path, e.description]));
    expect(byPath["references/owasp.md"]).toBe("OWASP Top 10");
    expect(byPath["templates/report.md"]).toBe("report");
  });

  it("counts SKILL.md bytes toward the 256KB package limit", async () => {
    const dir = await skillDir();
    await mkdir(join(dir, "references"), { recursive: true });
    // SKILL.md 已占 240KB，再加一个 20KB 资源会超过 256KB 整包上限
    await writeFile(join(dir, "references", "a.md"), "x".repeat(20_000));
    const { entries, warnings } = await scanSkillResources(dir, "test", 240_000);
    expect(entries).toEqual([]);
    expect(warnings.some((w) => w.includes("package limit"))).toBe(true);
  });
});
