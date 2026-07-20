import { describe, expect, it, vi } from "vitest";

import { buildMemoryPromptSection } from "../src/prompt/memory-section.js";
import type { LoadedMemory, MemoryEntry } from "../src/memory/episodic/types.js";

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    path: "/project/.loopforge/memory/feedback/testing.md",
    type: "feedback",
    slug: "testing",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    content: "Use unit tests.",
    why: "User said full tests are slow",
    truncated: false,
    ...overrides,
  };
}

function memory(entries: MemoryEntry[]): LoadedMemory {
  return {
    entries,
    totalBytes: entries.reduce(
      (sum, item) => sum + Buffer.byteLength(item.content, "utf8"),
      0,
    ),
    wasTruncated: false,
    droppedCount: 0,
  };
}

describe("buildMemoryPromptSection", () => {
  it("returns priority=200 with drift education", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T00:00:00Z"));

    const section = buildMemoryPromptSection(memory([entry()]));

    expect(section.priority).toBe(200);
    expect(section.body).toContain("# Memory");
    expect(section.body).toContain("某时刻的观察");
    expect(section.body).toContain("必须验证后再采信");
    vi.useRealTimers();
  });

  it("groups entries by type", () => {
    const section = buildMemoryPromptSection(
      memory([
        entry({ type: "user", slug: "preference" }),
        entry({ type: "feedback", slug: "testing" }),
        entry({ type: "project", slug: "stack" }),
        entry({ type: "reference", slug: "wiki" }),
      ]),
    );

    expect(section.body).toContain("## User Context");
    expect(section.body).toContain("## Feedback on How to Work");
    expect(section.body).toContain("## Project Context");
    expect(section.body).toContain("## External References");
  });

  it("marks memories older than 30 days as stale", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T00:00:00Z"));

    const section = buildMemoryPromptSection(
      memory([entry({ updatedAt: "2026-05-01T00:00:00Z" })]),
    );

    expect(section.body).toContain("### testing ⚠️");
    expect(section.body).toContain("updated 75 days ago");
    vi.useRealTimers();
  });

  it("describes dropped entries when total truncation occurred", () => {
    const loaded = memory([entry()]);
    loaded.wasTruncated = true;
    loaded.droppedCount = 3;

    expect(buildMemoryPromptSection(loaded).body).toContain(
      "本次启动未加载 3 条较旧记忆",
    );
  });
});
