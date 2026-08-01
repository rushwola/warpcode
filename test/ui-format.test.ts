import { describe, expect, it } from "vitest";
import {
  summarizeToolInputForUi,
  summarizeToolResultForUi,
} from "../src/entrypoints/shared/ui-adapter.js";

describe("summarizeToolInputForUi", () => {
  it("extracts path for read_file", () => {
    expect(summarizeToolInputForUi("read_file", { path: "src/foo.ts" })).toBe(
      "src/foo.ts",
    );
  });

  it("extracts path for edit_file", () => {
    expect(summarizeToolInputForUi("edit_file", { path: "src/foo.ts" })).toBe(
      "src/foo.ts",
    );
  });

  it("truncates bash command to 40 chars", () => {
    const long = "a".repeat(50);
    const result = summarizeToolInputForUi("bash", { command: long });
    expect(result.length).toBeLessThanOrEqual(41); // 40 + …
    expect(result.endsWith("…")).toBe(true);
  });

  it("shows query for web_search", () => {
    expect(
      summarizeToolInputForUi("web_search", { query: "test query" }),
    ).toBe('"test query"');
  });

  it("shows item count for update_todo", () => {
    expect(
      summarizeToolInputForUi("update_todo", { items: [{}, {}, {}] }),
    ).toBe("3 items");
  });

  it("shows slug and type for write_memory", () => {
    expect(
      summarizeToolInputForUi("write_memory", {
        slug: "my-slug",
        type: "project",
      }),
    ).toBe("my-slug (project)");
  });

  it("handles null/undefined input", () => {
    expect(summarizeToolInputForUi("read_file", null)).toBe("read_file");
    expect(summarizeToolInputForUi("read_file", undefined)).toBe("read_file");
  });
});

describe("summarizeToolResultForUi", () => {
  it("extracts line count for read_file from content", () => {
    const content = "line1\nline2\nline3";
    expect(
      summarizeToolResultForUi("read_file", content, { path: "foo.ts" }),
    ).toBe("foo.ts (3 lines)");
  });

  it("shows exit code for bash", () => {
    const result = summarizeToolResultForUi(
      "bash",
      "output",
      { command: "npm test", exitCode: 1 },
    );
    expect(result).toContain("exit 1");
  });

  it("shows timed out for bash", () => {
    const result = summarizeToolResultForUi(
      "bash",
      "",
      { command: "long-cmd", timedOut: true, exitCode: null },
    );
    expect(result).toContain("timed out");
  });

  it("shows file count for glob from array content", () => {
    const content = ["a.ts", "b.ts", "c.ts"];
    expect(summarizeToolResultForUi("glob", content, {})).toBe("3 files");
  });

  it("falls back to first line for unknown string content", () => {
    expect(
      summarizeToolResultForUi("custom_tool", "hello world\nline2", {}),
    ).toBe("hello world");
  });

  it("truncates long first line", () => {
    const long = "a".repeat(100);
    const result = summarizeToolResultForUi("custom_tool", long, {});
    expect(result.length).toBeLessThanOrEqual(61); // 60 + …
  });
});
