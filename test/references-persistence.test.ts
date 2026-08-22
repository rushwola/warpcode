/**
 * v1.2.2 PR-5 bugfix regression：references 配置写盘后 schema 校验通过。
 *
 * 验证 updateConfigField 写入 references 段到 warpcode.jsonc 后，
 * 重新 loadConfig 能解析出 references 数组且每项字段正确。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadConfig } from "../src/config/loader.js";
import { updateConfigField } from "../src/runtime/config.js";
import { REFERENCE_NAME_PATTERN } from "../src/config/types.js";

let tmpRoot: string;
const originalModel = process.env.WARPCODE_MODEL;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-refrpersist-"));
  // 测试隔离：用户的终端可能设了 WARPCODE_MODEL=xxx（无 provider），会让 loadConfig 抛错。
  delete process.env.WARPCODE_MODEL;
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  if (originalModel !== undefined) process.env.WARPCODE_MODEL = originalModel;
});

describe("references 配置持久化 (v1.2.2 bugfix regression)", () => {
  it("写入 local reference 后 loadConfig 能解析", () => {
    const ref = {
      name: "shared-sdk",
      type: "local" as const,
      path: "/tmp/shared-sdk",
      description: "内部 SDK",
      hidden: false,
    };
    updateConfigField(tmpRoot, "project", ["references"], [ref]);

    // 重新读
    const cfg = loadConfig({ cwd: tmpRoot });
    expect(cfg.references).toEqual([ref]);
  });

  it("写入 git reference 后 loadConfig 能解析", () => {
    const ref = {
      name: "design-system",
      type: "git" as const,
      url: "https://github.com/org/ds.git",
      branch: "main",
      description: "设计系统",
      hidden: false,
    };
    updateConfigField(tmpRoot, "project", ["references"], [ref]);

    const cfg = loadConfig({ cwd: tmpRoot });
    expect(cfg.references).toHaveLength(1);
    expect(cfg.references[0]).toEqual(ref);
  });

  it("写入多个 reference 后保留顺序", () => {
    const refs = [
      { name: "a", type: "local" as const, path: "/a", description: null, hidden: false },
      { name: "b", type: "git" as const, url: "https://x.com/y.git", branch: "main", description: null, hidden: false },
      { name: "c", type: "local" as const, path: "/c", description: "c desc", hidden: false },
    ];
    updateConfigField(tmpRoot, "project", ["references"], refs);

    const cfg = loadConfig({ cwd: tmpRoot });
    expect(cfg.references.map((r) => r.name)).toEqual(["a", "b", "c"]);
  });

  it("append：保留已有 reference + 新增", () => {
    const first = { name: "first", type: "local" as const, path: "/a", description: null, hidden: false };
    updateConfigField(tmpRoot, "project", ["references"], [first]);

    const second = { name: "second", type: "git" as const, url: "https://x.com/y.git", branch: "main", description: null, hidden: false };
    const cur = loadConfig({ cwd: tmpRoot }).references;
    updateConfigField(tmpRoot, "project", ["references"], [...cur, second]);

    const cfg = loadConfig({ cwd: tmpRoot });
    expect(cfg.references.map((r) => r.name)).toEqual(["first", "second"]);
  });

  it("remove：保留其他 reference + 移除指定项", () => {
    const a = { name: "a", type: "local" as const, path: "/a", description: null, hidden: false };
    const b = { name: "b", type: "local" as const, path: "/b", description: null, hidden: false };
    updateConfigField(tmpRoot, "project", ["references"], [a, b]);

    const cur = loadConfig({ cwd: tmpRoot }).references;
    updateConfigField(tmpRoot, "project", ["references"], cur.filter((r) => r.name !== "a"));

    const cfg = loadConfig({ cwd: tmpRoot });
    expect(cfg.references.map((r) => r.name)).toEqual(["b"]);
  });

  it("name 必须匹配 NAME_RE（与 UI 校验一致）", () => {
    // 这是 contract 测试：UI 的 NAME_RE 与 schema 的 REFERENCE_NAME_PATTERN 必须一致
    expect(REFERENCE_NAME_PATTERN.test("shared-sdk")).toBe(true);
    expect(REFERENCE_NAME_PATTERN.test("BadName")).toBe(false);
    expect(REFERENCE_NAME_PATTERN.test("1sdk")).toBe(false);
    expect(REFERENCE_NAME_PATTERN.test("")).toBe(false);
  });
});