import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { writeMemoryTool } from "../src/tools/write-memory.js";
import { PermissionGate } from "../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";
import { createWorkspace } from "../src/workspace/workspace.js";
import { ReadTracker } from "../src/tools/read-tracker.js";
import type { PermissionPolicy } from "../src/permissions/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentloom-write-memory-"));
  tempDirs.push(dir);
  return dir;
}

function context(root: string) {
  return {
    workspace: createWorkspace(root),
    readTracker: new ReadTracker(),
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("write_memory tool", () => {
  it("prepare validates input and creates a complete preview without writing", async () => {
    const root = await makeTempDir();
    const action = await writeMemoryTool.prepare!(
      {
        type: "feedback",
        slug: "testing-preference",
        content: "Use npm run test:unit.",
        why: "Full tests are slow",
      },
      context(root),
    );

    expect(action.prompt.toolName).toBe("write_memory");
    expect(action.prompt.path).toBe(
      ".agentloom/memory/feedback/testing-preference.md",
    );
    expect(action.prompt.diff).toContain("Use npm run test:unit.");
    await expect(
      readFile(
        path.join(
          root,
          ".agentloom",
          "memory",
          "feedback",
          "testing-preference.md",
        ),
      ),
    ).rejects.toThrow();
  });

  it("rejects empty content or why", async () => {
    const root = await makeTempDir();
    await expect(
      writeMemoryTool.prepare!(
        {
          type: "user",
          slug: "empty-content",
          content: "   ",
          why: "reason",
        },
        context(root),
      ),
    ).rejects.toThrow(/content must not be empty/);

    await expect(
      writeMemoryTool.prepare!(
        {
          type: "user",
          slug: "empty-why",
          content: "content",
          why: "   ",
        },
        context(root),
      ),
    ).rejects.toThrow(/why must not be empty/);
  });

  it("rejects why over 500 bytes", async () => {
    const root = await makeTempDir();
    await expect(
      writeMemoryTool.prepare!(
        {
          type: "user",
          slug: "too-much-why",
          content: "content",
          why: "x".repeat(501),
        },
        context(root),
      ),
    ).rejects.toThrow(/500/);
  });

  it("rejects path traversal slugs during prepare", async () => {
    const root = await makeTempDir();
    await expect(
      writeMemoryTool.prepare!(
        {
          type: "project",
          slug: "../evil",
          content: "bad",
          why: "bad",
        },
        context(root),
      ),
    ).rejects.toThrow(/kebab-case/);
  });

  it("rejects content over 2KB", async () => {
    const root = await makeTempDir();
    await expect(
      writeMemoryTool.prepare!(
        {
          type: "project",
          slug: "too-large",
          content: "x".repeat(2001),
          why: "large",
        },
        context(root),
      ),
    ).rejects.toThrow(/2000/);
  });

  it("commit writes the topic file and MEMORY.md index", async () => {
    const root = await makeTempDir();
    const action = await writeMemoryTool.prepare!(
      {
        type: "feedback",
        slug: "testing-preference",
        content: "Use npm run test:unit.",
        why: "Full tests are slow",
      },
      context(root),
    );

    const result = await action.commit();
    const file = await readFile(
      path.join(
        root,
        ".agentloom",
        "memory",
        "feedback",
        "testing-preference.md",
      ),
      "utf8",
    );
    const index = await readFile(
      path.join(root, ".agentloom", "memory", "MEMORY.md"),
      "utf8",
    );

    expect(file).toContain("type: feedback");
    expect(file).toContain("Use npm run test:unit.");
    expect(index).toContain("[feedback] testing-preference");
    expect(result.metadata?.kind).toBe("memory_written");
  });

  it("rejects a symlinked .agentloom directory", async () => {
    const root = await makeTempDir();
    const outside = await makeTempDir();
    await mkdir(path.join(outside, "memory"), { recursive: true });
    await symlink(outside, path.join(root, ".agentloom"));

    const action = await writeMemoryTool.prepare!(
      {
        type: "project",
        slug: "symlink-probe",
        content: "Must stay inside workspace.",
        why: "security probe",
      },
      context(root),
    );

    await expect(action.commit()).rejects.toThrow(/symbolic link/);
  });

  it("preserves created timestamp when overwriting the same memory", async () => {
    const root = await makeTempDir();
    const first = await writeMemoryTool.prepare!(
      {
        type: "project",
        slug: "stack-decision",
        content: "Use Vitest.",
        why: "Initial decision",
      },
      context(root),
    );
    await first.commit();
    const firstRaw = await readFile(
      path.join(root, ".agentloom", "memory", "project", "stack-decision.md"),
      "utf8",
    );
    const createdLine = firstRaw.match(/^created: (.+)$/m)?.[1];

    const second = await writeMemoryTool.prepare!(
      {
        type: "project",
        slug: "stack-decision",
        content: "Use Vitest and coverage.",
        why: "Updated decision",
      },
      context(root),
    );
    const result = await second.commit();
    const secondRaw = await readFile(
      path.join(root, ".agentloom", "memory", "project", "stack-decision.md"),
      "utf8",
    );

    expect(secondRaw).toContain(`created: ${createdLine}`);
    expect(result.metadata?.created).toBe(false);
  });
});

describe("write_memory permission behavior", () => {
  it("forces confirm in bypassPermissions mode", () => {
    const policy: PermissionPolicy = {
      mode: "bypassPermissions",
      rules: [{ tool: "write_memory", behavior: "allow", source: "config" }],
    };
    const decision = new PermissionGate(policy).checkPreparedAction({
      toolName: "write_memory",
      message: "Save memory?",
    });
    expect(decision.behavior).toBe("confirm");
  });

  it("denies in dontAsk mode", () => {
    const policy: PermissionPolicy = {
      mode: "dontAsk",
      rules: DEFAULT_PERMISSION_POLICY.rules,
    };
    const decision = new PermissionGate(policy).checkPreparedAction({
      toolName: "write_memory",
      message: "Save memory?",
    });
    expect(decision.behavior).toBe("deny");
  });
});
