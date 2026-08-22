/**
 * <available_references> prompt 段测试（v1.2.2）。
 *
 * 覆盖：无 description 不注入；status=error 不注入；priority=70；完整格式正确。
 */
import { describe, expect, it } from "vitest";

import { buildAvailableReferencesSection } from "../src/references/prompt-section.js";
import type { AttachedReference } from "../src/references/types.js";

function localRef(name: string, description: string | null, status: AttachedReference["status"] = "ready"): AttachedReference {
  return {
    name,
    type: "local",
    absDir: `/tmp/${name}`,
    description,
    status,
    hidden: false,
  };
}

function gitRef(name: string, description: string | null, status: AttachedReference["status"] = "ready"): AttachedReference {
  return {
    name,
    type: "git",
    absDir: `/tmp/repos/${name}`,
    description,
    status,
    origin: { url: `https://github.com/${name}.git`, branch: "main" },
    hidden: false,
  };
}

describe("buildAvailableReferencesSection (v1.2.2)", () => {
  it("返回 null 当无 reference", () => {
    expect(buildAvailableReferencesSection([])).toBeNull();
  });

  it("返回 null 当所有 reference 无 description", () => {
    const refs = [localRef("sdk", null), gitRef("infra", null)];
    expect(buildAvailableReferencesSection(refs)).toBeNull();
  });

  it("返回 null 当所有 reference status=error", () => {
    const refs = [localRef("sdk", "内部 SDK", { kind: "error", message: "x" })];
    expect(buildAvailableReferencesSection(refs)).toBeNull();
  });

  it("跳过 status=loading 的 reference", () => {
    const refs = [localRef("loading", "还在加载", "loading")];
    expect(buildAvailableReferencesSection(refs)).toBeNull();
  });

  it("包含 description + status=ready 的 local reference", () => {
    const section = buildAvailableReferencesSection([localRef("sdk", "内部 SDK")]);
    expect(section).not.toBeNull();
    expect(section!.priority).toBe(70);
    expect(section!.heading).toBe("Available References");
    expect(section!.body).toContain("sdk (local): 内部 SDK");
    expect(section!.body).toContain("@<name>/<relpath>");
  });

  it("包含 git reference 时显示 branch tag", () => {
    const section = buildAvailableReferencesSection([gitRef("design-system", "前端设计系统")]);
    expect(section!.body).toContain("design-system (git @ main): 前端设计系统");
  });

  it("status=behind 不被过滤（仍是可用 reference）", () => {
    const refs = [localRef("sdk", "内部 SDK", { kind: "behind", commits: 3 })];
    const section = buildAvailableReferencesSection(refs);
    expect(section).not.toBeNull();
    expect(section!.body).toContain("sdk (local): 内部 SDK");
  });

  it("混合：有 description 的注入，无 description 的跳过", () => {
    const refs = [
      localRef("sdk", "内部 SDK"),
      gitRef("infra", null), // 无描述 → 跳过
      localRef("design-system", "设计系统"),
    ];
    const section = buildAvailableReferencesSection(refs)!;
    expect(section.body).toContain("sdk");
    expect(section.body).toContain("design-system");
    expect(section.body).not.toContain("infra");
  });
});