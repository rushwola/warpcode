import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveSafePath, WorkspacePathError } from "../src/workspace/path-safety.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("workspace path safety", () => {
  it("resolves relative paths inside workspace root", async () => {
    const root = await createTempDir();

    expect(resolveSafePath(root, "README.md")).toBe(path.join(root, "README.md"));
    expect(resolveSafePath(root, "src/../README.md")).toBe(path.join(root, "README.md"));
  });

  it("rejects paths outside workspace root", async () => {
    const root = await createTempDir();

    expect(() => resolveSafePath(root, "../secret.txt")).toThrow(WorkspacePathError);
    expect(() => resolveSafePath(root, path.join(path.dirname(root), "secret.txt"))).toThrow(
      WorkspacePathError,
    );
  });
});

describe("workspace", () => {
  it("reads files through the workspace boundary", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "docs"));
    await writeFile(path.join(root, "docs", "note.md"), "hello workspace", "utf8");

    const workspace = createWorkspace(root);

    await expect(workspace.readFile("docs/note.md")).resolves.toBe("hello workspace");
  });
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "loopforge-workspace-"));
  tempDirs.push(dir);
  return dir;
}
