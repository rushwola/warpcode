/**
 * mergeReferences 合并语义测试（v1.2.2）。
 *
 * 覆盖：
 * - 全局与项目都空 → undefined（与 lsp 同形态）
 * - 全局有 / 项目空 → 全局保留
 * - 全局空 / 项目有 → 项目保留
 * - 同 name：项目覆盖全局（字段级 patch）
 * - 不同 name：都保留（项目新条目追加到末尾）
 * - 跨 type patch（global local + project git）兜底保留 global
 */
import { describe, expect, it } from "vitest";

import { mergeReferences } from "../src/config/merge.js";

describe("mergeReferences (v1.2.2)", () => {
  it("两层都空返回 undefined", () => {
    expect(mergeReferences(undefined, undefined)).toBeUndefined();
  });

  it("只全局有：保留全局条目", () => {
    const result = mergeReferences(
      [{ name: "sdk", type: "local", path: "../a" }],
      undefined,
    );
    expect(result).toEqual([{ name: "sdk", type: "local", path: "../a" }]);
  });

  it("只项目有：保留项目条目", () => {
    const result = mergeReferences(
      undefined,
      [{ name: "sdk", type: "local", path: "../a" }],
    );
    expect(result).toEqual([{ name: "sdk", type: "local", path: "../a" }]);
  });

  it("同 name：项目覆盖全局（path）", () => {
    const result = mergeReferences(
      [{ name: "sdk", type: "local", path: "../global-a" }],
      [{ name: "sdk", type: "local", path: "../project-b" }],
    );
    expect(result).toEqual([{ name: "sdk", type: "local", path: "../project-b" }]);
  });

  it("同 name：项目补 description，全局保留 path", () => {
    const result = mergeReferences(
      [{ name: "sdk", type: "local", path: "../a" }],
      [{ name: "sdk", type: "local", path: "../a", description: "项目覆盖描述" }],
    );
    expect(result?.[0]).toEqual({
      name: "sdk",
      type: "local",
      path: "../a",
      description: "项目覆盖描述",
    });
  });

  it("不同 name：都保留，顺序是 global 在前 project 新条目在后", () => {
    const result = mergeReferences(
      [{ name: "global-only", type: "local", path: "../g" }],
      [{ name: "project-only", type: "local", path: "../p" }],
    );
    expect(result?.map((r) => r.name)).toEqual(["global-only", "project-only"]);
  });

  it("混合：同 name 覆盖 + 不同 name 追加", () => {
    const result = mergeReferences(
      [
        { name: "shared", type: "local", path: "../g-shared" },
        { name: "global-only", type: "local", path: "../g" },
      ],
      [
        { name: "shared", type: "local", path: "../p-shared" },
        { name: "project-only", type: "local", path: "../p" },
      ],
    );
    expect(result?.map((r) => `${r.name}:${(r as { path: string }).path}`)).toEqual([
      "shared:../p-shared",
      "global-only:../g",
      "project-only:../p",
    ]);
  });

  it("git 同 name：项目覆盖 url/branch", () => {
    const result = mergeReferences(
      [{ name: "ds", type: "git", url: "https://global/ds.git", branch: "main" }],
      [{ name: "ds", type: "git", url: "https://project/ds.git", branch: "develop" }],
    );
    expect(result?.[0]).toMatchObject({
      name: "ds",
      type: "git",
      url: "https://project/ds.git",
      branch: "develop",
    });
  });

  it("跨 type patch 兜底保留 global", () => {
    // schema 阶段同 name 已被各自 type 校验，这里是合并兜底。
    const result = mergeReferences(
      [{ name: "weird", type: "local", path: "../g" }],
      [{ name: "weird", type: "git", url: "https://p/x.git" }], // 不应出现但合并兜底
    );
    expect(result?.[0]).toMatchObject({ name: "weird", type: "local", path: "../g" });
  });

  it("project 不补 description 时保留全局 description", () => {
    const result = mergeReferences(
      [{ name: "sdk", type: "local", path: "../a", description: "全局描述" }],
      [{ name: "sdk", type: "local", path: "../b" }],
    );
    expect(result?.[0]).toMatchObject({ path: "../b", description: "全局描述" });
  });
});