import { describe, expect, it } from "vitest";

import { detectConflicts } from "../src/memory/instructions/conflict-detect.js";
import type { LoadedInstruction } from "../src/memory/instructions/types.js";

function makeInst(
  scope: LoadedInstruction["scope"],
  content: string,
  path = "/fake/path/AGENTS.md",
): LoadedInstruction {
  return { scope, content, path, truncated: false };
}

describe("detectConflicts", () => {
  it("detects package manager conflict between global and project", () => {
    const instructions: LoadedInstruction[] = [
      makeInst("global", "Use npm for all dependencies", "/home/user/.loopforge/AGENTS.md"),
      makeInst("project", "This project uses pnpm. Install with pnpm install.", "/project/AGENTS.md"),
    ];

    const conflicts = detectConflicts(instructions);

    const pkgConflict = conflicts.find((c) => c.label === "包管理器");
    expect(pkgConflict).toBeDefined();
    expect(pkgConflict!.occurrences).toHaveLength(2);
    expect(pkgConflict!.occurrences[0].scope).toBe("global");
    expect(pkgConflict!.occurrences[1].scope).toBe("project");
  });

  it("does not report conflict when same value appears across scopes", () => {
    const instructions: LoadedInstruction[] = [
      makeInst("global", "Use npm"),
      makeInst("project", "Use npm for this project too"),
    ];

    const conflicts = detectConflicts(instructions);

    const pkgConflict = conflicts.find((c) => c.label === "包管理器");
    expect(pkgConflict).toBeUndefined();
  });

  it("does not report conflict with only one instruction file", () => {
    const instructions: LoadedInstruction[] = [
      makeInst("project", "Use npm and TypeScript"),
    ];

    const conflicts = detectConflicts(instructions);

    expect(conflicts).toHaveLength(0);
  });

  it("does not detect same-scope internal contradictions", () => {
    // 同一个文件里既提 npm 又提 pnpm（可能是在说明历史迁移），不检测
    const instructions: LoadedInstruction[] = [
      makeInst("project", "We used to use npm but now use pnpm"),
    ];

    const conflicts = detectConflicts(instructions);

    // 同 scope 只记录第一次命中，所以不会有跨 scope 冲突
    expect(conflicts).toHaveLength(0);
  });

  it("detects language preference conflict", () => {
    const instructions: LoadedInstruction[] = [
      makeInst("global", "Always answer in English"),
      makeInst("project", "所有注释使用中文"),
    ];

    const conflicts = detectConflicts(instructions);

    const langConflict = conflicts.find((c) => c.label === "语言偏好");
    expect(langConflict).toBeDefined();
    expect(langConflict!.occurrences).toHaveLength(2);
  });

  it("returns empty array when no conflicts exist across different rules", () => {
    const instructions: LoadedInstruction[] = [
      makeInst("global", "Use npm. Answer in Chinese."),
      makeInst("project", "Use vitest for testing. Write in TypeScript."),
    ];

    const conflicts = detectConflicts(instructions);

    // npm 只在 global，vitest 只在 project，Chinese 只在 global，TypeScript 只在 project → 无冲突
    expect(conflicts).toHaveLength(0);
  });
});
