import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadEpisodicMemory } from "../src/memory/episodic/load.js";
import { stringifyFrontmatter } from "../src/memory/episodic/frontmatter.js";
import {
  MAX_MEMORY_FILE_SIZE,
  MAX_TOTAL_MEMORY_SIZE,
} from "../src/memory/episodic/types.js";

const tempDirs: string[] = [];
const originalDisable = process.env.AGENT_LOOM_DISABLE_MEMORY;

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentloom-memory-load-"));
  tempDirs.push(dir);
  return dir;
}

async function writeMemory(
  root: string,
  type: string,
  slug: string,
  content: string,
  updated = "2026-01-01T00:00:00.000Z",
): Promise<void> {
  const dir = path.join(root, ".agentloom", "memory", type);
  await mkdir(dir, { recursive: true });
  const frontmatter = stringifyFrontmatter({
    type,
    slug,
    created: updated,
    updated,
    why: "test reason",
  });
  await writeFile(path.join(dir, `${slug}.md`), `${frontmatter}\n\n${content}\n`);
}

afterEach(async () => {
  if (originalDisable === undefined) {
    delete process.env.AGENT_LOOM_DISABLE_MEMORY;
  } else {
    process.env.AGENT_LOOM_DISABLE_MEMORY = originalDisable;
  }
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("loadEpisodicMemory", () => {
  it("loads a valid memory file as structured data", async () => {
    const root = await makeTempDir();
    await writeMemory(root, "feedback", "testing-preference", "Use unit tests.");

    const result = await loadEpisodicMemory(root);

    expect(result?.entries).toHaveLength(1);
    expect(result?.entries[0]).toMatchObject({
      type: "feedback",
      slug: "testing-preference",
      content: "Use unit tests.",
      why: "test reason",
      truncated: false,
    });
  });

  it("skips files without frontmatter and warns", async () => {
    const root = await makeTempDir();
    const dir = path.join(root, ".agentloom", "memory", "project");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "bad.md"), "no frontmatter");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await loadEpisodicMemory(root)).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it("skips files with invalid timestamps or empty content", async () => {
    const root = await makeTempDir();
    const dir = path.join(root, ".agentloom", "memory", "project");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "bad-time.md"),
      `${stringifyFrontmatter({
        type: "project",
        slug: "bad-time",
        created: "not-a-date",
        updated: "not-a-date",
        why: "bad",
      })}\n\ncontent\n`,
    );
    await writeFile(
      path.join(dir, "empty.md"),
      `${stringifyFrontmatter({
        type: "project",
        slug: "empty",
        created: "2026-01-01T00:00:00Z",
        updated: "2026-01-01T00:00:00Z",
        why: "empty",
      })}\n\n   \n`,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await loadEpisodicMemory(root)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("truncates a single file to the UTF-8 byte limit", async () => {
    const root = await makeTempDir();
    await writeMemory(root, "project", "large", "中".repeat(1000));

    const result = await loadEpisodicMemory(root);
    const entry = result!.entries[0];

    expect(entry.truncated).toBe(true);
    expect(Buffer.byteLength(entry.content, "utf8")).toBeLessThanOrEqual(
      MAX_MEMORY_FILE_SIZE,
    );
  });

  it("drops older entries when the total exceeds 32KB", async () => {
    const root = await makeTempDir();
    // 单文件上限 2KB，需要 17 个文件才能超过 32KB 总量。
    for (let i = 0; i < 18; i++) {
      await writeMemory(
        root,
        "project",
        `memory-${i}`,
        "x".repeat(MAX_MEMORY_FILE_SIZE),
        new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
      );
    }

    const result = await loadEpisodicMemory(root);

    expect(result!.totalBytes).toBeLessThanOrEqual(MAX_TOTAL_MEMORY_SIZE);
    expect(result!.wasTruncated).toBe(true);
    expect(result!.droppedCount).toBeGreaterThan(0);
    expect(result!.entries[0].slug).toBe("memory-17");
  });

  it("returns null when disabled", async () => {
    const root = await makeTempDir();
    await writeMemory(root, "user", "preference", "Concise responses.");
    process.env.AGENT_LOOM_DISABLE_MEMORY = "1";

    expect(await loadEpisodicMemory(root)).toBeNull();
  });
});
