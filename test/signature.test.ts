import { describe, expect, it } from "vitest";

import { sampleSignature } from "../src/project-index/file-index/signature.js";

describe("sampleSignature", () => {
  it("returns a stable unsigned 32-bit value for the same input", () => {
    const paths = ["a.ts", "src/b.ts", "src/c.ts"];
    expect(sampleSignature(paths)).toBe(sampleSignature([...paths]));
    expect(sampleSignature(paths)).toBeGreaterThanOrEqual(0);
    expect(sampleSignature(paths)).toBeLessThanOrEqual(0xffffffff);
  });

  it("differs when the set changes", () => {
    const a = sampleSignature(["a.ts", "b.ts"]);
    const b = sampleSignature(["a.ts", "c.ts"]);
    expect(a).not.toBe(b);
  });

  it("is order-sensitive", () => {
    // 采样包含首段、按 stride 的片段和末段；重排大概率改变签名。
    const a = sampleSignature(["a.ts", "b.ts", "c.ts"]);
    const b = sampleSignature(["c.ts", "b.ts", "a.ts"]);
    expect(a).not.toBe(b);
  });

  it("incorporates length (different lengths with same sampled prefix differ)", () => {
    const short = sampleSignature(["same/path/file.ts"]);
    const long = sampleSignature([
      "same/path/file.ts",
      "same/path/file.ts",
      "same/path/file.ts",
    ]);
    expect(short).not.toBe(long);
  });

  it("handles empty input", () => {
    expect(typeof sampleSignature([])).toBe("number");
  });
});
