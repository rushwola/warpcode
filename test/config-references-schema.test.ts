/**
 * references 段 schema 校验测试（v1.2.2）。
 *
 * 覆盖：
 * - 合法 local / git 解析
 * - 缺字段报错带 JSON 路径（references[i].field）
 * - 未知字段严格拒绝
 * - name 必须 kebab-case
 * - git branch 缺省填 "main"
 * - 重复 name 报错
 * - features.references 布尔校验
 */
import { describe, expect, it } from "vitest";

import { validateConfig } from "../src/config/schema.js";

describe("validateConfig: references 段 (v1.2.2)", () => {
  it("解析合法 local reference", () => {
    const { config: cfg, errors } = validateConfig({
      references: [
        { name: "sdk", type: "local", path: "../shared-sdk", description: "内部 SDK" },
      ],
    });
    expect(errors).toEqual([]);
    expect(cfg.references).toEqual([
      { name: "sdk", type: "local", path: "../shared-sdk", description: "内部 SDK" },
    ]);
  });

  it("解析合法 git reference，branch 缺省填 main", () => {
    const { config: cfg, errors } = validateConfig({
      references: [
        { name: "design-system", type: "git", url: "https://github.com/org/ds.git", description: "设计系统" },
      ],
    });
    expect(errors).toEqual([]);
    expect(cfg.references).toEqual([
      {
        name: "design-system",
        type: "git",
        url: "https://github.com/org/ds.git",
        branch: "main",
        description: "设计系统",
      },
    ]);
  });

  it("解析合法 git reference 显式 branch", () => {
    const { config: cfg, errors } = validateConfig({
      references: [
        { name: "infra", type: "git", url: "git@github.com:org/infra.git", branch: "develop" },
      ],
    });
    expect(errors).toEqual([]);
    expect(cfg.references?.[0]).toMatchObject({ branch: "develop" });
  });

  it("接受空 references 数组", () => {
    const { config: cfg, errors } = validateConfig({ references: [] });
    expect(errors).toEqual([]);
    expect(cfg.references).toEqual([]);
  });

  it("local 缺 path 报错带 references[0].path", () => {
    const { errors } = validateConfig({
      references: [{ name: "sdk", type: "local", description: "no path" }],
    });
    expect(errors.some((e) => e.path === "references[0].path")).toBe(true);
    expect(errors.find((e) => e.path === "references[0].path")?.message).toMatch(/non-empty "path"/);
  });

  it("local 缺 name 报错", () => {
    const { errors } = validateConfig({
      references: [{ type: "local", path: "../foo" }],
    });
    expect(errors.some((e) => e.path === "references[0].name")).toBe(true);
  });

  it("git 缺 url 报错带 references[0].url", () => {
    const { errors } = validateConfig({
      references: [{ name: "ds", type: "git" }],
    });
    expect(errors.some((e) => e.path === "references[0].url")).toBe(true);
  });

  it("type 不是 local/git 报错", () => {
    const { errors } = validateConfig({
      references: [{ name: "weird", type: "svn", url: "x" }],
    });
    expect(errors.some((e) => e.path === "references[0].type")).toBe(true);
    expect(errors.find((e) => e.path === "references[0].type")?.message).toMatch(/local.*git/);
  });

  it("references 段不是数组报错", () => {
    const { errors } = validateConfig({ references: { sdk: "x" } });
    expect(errors[0]?.path).toBe("references");
    expect(errors[0]?.message).toMatch(/expected an array/);
  });

  it("name 不符合 kebab-case 报错", () => {
    const { errors } = validateConfig({
      references: [{ name: "BadName", type: "local", path: "../x" }],
    });
    expect(errors.some((e) => e.path === "references[0].name")).toBe(true);
    expect(errors.find((e) => e.path === "references[0].name")?.message).toMatch(/lowercase/);
  });

  it("name 以数字开头报错", () => {
    const { errors } = validateConfig({
      references: [{ name: "1sdk", type: "local", path: "../x" }],
    });
    expect(errors.some((e) => e.path === "references[0].name")).toBe(true);
  });

  it("未知字段（如 foo）严格拒绝", () => {
    const { errors } = validateConfig({
      references: [{ name: "sdk", type: "local", path: "../x", foo: "bar" }],
    });
    expect(errors.some((e) => e.path === "references[0].foo")).toBe(true);
  });

  it("单条 reference 不是对象报错", () => {
    const { errors } = validateConfig({
      references: ["just-a-string"],
    });
    expect(errors.some((e) => e.path === "references[0]")).toBe(true);
  });

  it("重复 name 报错", () => {
    const { errors } = validateConfig({
      references: [
        { name: "sdk", type: "local", path: "../a" },
        { name: "sdk", type: "local", path: "../b" },
      ],
    });
    expect(errors.some((e) => e.path === "references[1].name" && /duplicate/i.test(e.message))).toBe(true);
  });

  it("description / hidden 可缺省（schema 不补默认值，留给 loader 归一）", () => {
    const { config: cfg, errors } = validateConfig({
      references: [{ name: "silent", type: "local", path: "../x" }],
    });
    expect(errors).toEqual([]);
    const ref = cfg.references?.[0] as { description?: string; hidden?: boolean };
    expect(ref.description).toBeUndefined();
    expect(ref.hidden).toBeUndefined();
  });

  it("hidden: true 通过校验", () => {
    const { errors } = validateConfig({
      references: [{ name: "silent", type: "local", path: "../x", hidden: true }],
    });
    expect(errors).toEqual([]);
  });

  it("顶层 references 段被严格拒绝未知字段", () => {
    const { errors } = validateConfig({
      references: [{ name: "sdk", type: "local", path: "../x" }],
      referenceCache: "~/.warpcode/repos",
    });
    expect(errors.some((e) => e.path === "referenceCache")).toBe(true);
  });
});

describe("validateConfig: features.references (v1.2.2)", () => {
  it("features.references 接受 boolean", () => {
    const { errors } = validateConfig({ features: { references: true } });
    expect(errors).toEqual([]);
  });

  it("features.references 非 boolean 报错", () => {
    const { errors } = validateConfig({ features: { references: "yes" } });
    expect(errors.some((e) => e.path === "features.references")).toBe(true);
  });
});