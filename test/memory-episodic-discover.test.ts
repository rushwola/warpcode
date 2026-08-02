import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { discoverMemoryFiles } from "../src/memory/episodic/discover.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentloom-memory-discover-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("discoverMemoryFiles", () => {
  it("returns [] when the memory directory does not exist", async () => {
    expect(await discoverMemoryFiles(await makeTempDir())).toEqual([]);
  });

  it("discovers markdown files under valid type directories", async () => {
    const root = await makeTempDir();
    const dir = path.join(root, ".agentloom", "memory", "feedback");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "testing-preference.md"), "test");

    expect(await discoverMemoryFiles(root)).toEqual([
      {
        path: path.join(dir, "testing-preference.md"),
        type: "feedback",
        slug: "testing-preference",
      },
    ]);
  });

  it("ignores unknown directories and non-markdown files", async () => {
    const root = await makeTempDir();
    const randomDir = path.join(root, ".agentloom", "memory", "random");
    const projectDir = path.join(root, ".agentloom", "memory", "project");
    await mkdir(randomDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(randomDir, "ignored.md"), "x");
    await writeFile(path.join(projectDir, "ignored.txt"), "x");

    expect(await discoverMemoryFiles(root)).toEqual([]);
  });

  it("does not traverse parent directories", async () => {
    const root = await makeTempDir();
    const child = path.join(root, "child");
    const parentMemory = path.join(root, ".agentloom", "memory", "user");
    await mkdir(child, { recursive: true });
    await mkdir(parentMemory, { recursive: true });
    await writeFile(path.join(parentMemory, "preference.md"), "x");

    expect(await discoverMemoryFiles(child)).toEqual([]);
  });
});
