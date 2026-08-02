import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { MAX_FILE_BYTES } from "../src/tools/limits.js";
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

  it("accepts absolute paths inside workspace root", async () => {
    const root = await createTempDir();
    const absolutePath = path.join(root, "src", "main.ts");

    expect(resolveSafePath(root, absolutePath)).toBe(absolutePath);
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

  it("returns stat information for files and directories", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src", "main.ts"), "hello", "utf8");

    const workspace = createWorkspace(root);

    await expect(workspace.stat("src")).resolves.toMatchObject({ type: "directory" });
    await expect(workspace.stat("src/main.ts")).resolves.toEqual({ type: "file", sizeBytes: 5 });
  });

  it("reads files with truncation metadata", async () => {
    const root = await createTempDir();
    await writeFile(path.join(root, "large.txt"), "a".repeat(MAX_FILE_BYTES + 1), "utf8");

    const workspace = createWorkspace(root);
    const result = await workspace.readFileWithMeta("large.txt");

    expect(result.content).toHaveLength(MAX_FILE_BYTES);
    expect(result.sizeBytes).toBe(MAX_FILE_BYTES + 1);
    expect(result.truncated).toBe(true);
  });

  it("lists direct children with relative paths and types while hiding ignored directories", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"));
    await mkdir(path.join(root, ".git"));
    await writeFile(path.join(root, "README.md"), "readme", "utf8");

    const workspace = createWorkspace(root);
    const entries = await workspace.listFiles();

    expect(entries).toEqual(
      expect.arrayContaining([
        { name: "src", path: "src", type: "directory" },
        { name: "README.md", path: "README.md", type: "file" },
      ]),
    );
    expect(entries).not.toContainEqual({ name: ".git", path: ".git", type: "directory" });
  });

  it("writes files through the workspace boundary", async () => {
    const root = await createTempDir();
    const workspace = createWorkspace(root);

    await expect(workspace.writeFile("note.txt", "hello write")).resolves.toEqual({
      path: "note.txt",
      sizeBytes: "hello write".length,
    });
    await expect(workspace.readFile("note.txt")).resolves.toBe("hello write");
  });

  it("rejects writing directories", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "docs"));
    const workspace = createWorkspace(root);

    await expect(workspace.writeFile("docs", "content")).rejects.toThrow("Path is a directory: docs");
  });

  it("rejects writes outside workspace root", async () => {
    const root = await createTempDir();
    const workspace = createWorkspace(root);

    await expect(workspace.writeFile("../outside.txt", "content")).rejects.toThrow(WorkspacePathError);
  });

  it("walks files recursively and skips ignored directories", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(path.join(root, ".git"), { recursive: true });
    await writeFile(path.join(root, "src", "main.ts"), "source", "utf8");
    await writeFile(path.join(root, "node_modules", "pkg", "index.ts"), "dependency", "utf8");
    await writeFile(path.join(root, ".git", "HEAD"), "ref", "utf8");

    const workspace = createWorkspace(root);
    const files: string[] = [];

    for await (const file of workspace.walkFiles()) {
      files.push(file.path);
    }

    expect(files).toEqual(["src/main.ts"]);
  });
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentloom-workspace-"));
  tempDirs.push(dir);
  return dir;
}
