/**
 * v2.1-L1 项目引用解析：新 BodyReference 与旧完整清单的形态判别。
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BodyStore } from "../../../src/v2/plugins/loader/body-store.js";
import {
  isBodyReference,
  resolveProjectBody,
  BodyReferenceError,
} from "../../../src/v2/plugins/loader/body-reference.js";
import type { BodyManifest } from "../../../src/v2/plugins/loader/body-manifest.js";

function makeBody(): BodyManifest {
  return {
    name: "writer",
    version: "1.0.0",
    primaryMeridian: "main",
    spiritSegment: "think",
    meridians: [{ name: "main", loop: true, slots: ["think"] }],
    plugins: [],
    bindings: [],
  };
}

function makeStoreWith(body: BodyManifest): { store: BodyStore } {
  const root = mkdtempSync(join(tmpdir(), "warpcode-ref-"));
  const store = new BodyStore({ bodiesRoot: root });
  store.saveManifest(body);
  return { store };
}

describe("v2.1-L1 isBodyReference 类型守卫", () => {
  it("含字符串 body 字段才是引用形态", () => {
    expect(isBodyReference({ body: "writer@1.0.0" })).toBe(true);
    expect(isBodyReference({ plugins: [] })).toBe(false);
    expect(isBodyReference(null)).toBe(false);
    expect(isBodyReference("writer@1")).toBe(false);
    expect(isBodyReference({ body: 123 })).toBe(false);
  });
});

describe("v2.1-L1 resolveProjectBody", () => {
  it("引用形态解析出全局库中的完整人体清单", () => {
    const { store } = makeStoreWith(makeBody());
    const result = resolveProjectBody(
      '{ "body": "writer@1.0.0" }',
      "assembly.jsonc",
      store,
    );
    expect(result.kind).toBe("reference");
    if (result.kind === "reference") {
      expect(result.manifest.name).toBe("writer");
    }
  });

  it("旧的完整三段清单识别为 legacy，不强制迁移", () => {
    const { store } = makeStoreWith(makeBody());
    const legacy = '{ "plugins": [], "meridians": [], "bindings": [] }';
    expect(resolveProjectBody(legacy, "assembly.jsonc", store)).toEqual({
      kind: "legacy",
    });
  });

  it("引用的人体不在库中时抛错，不静默回退默认", () => {
    const { store } = makeStoreWith(makeBody());
    expect(() =>
      resolveProjectBody('{ "body": "ghost@9.9.9" }', "assembly.jsonc", store),
    ).toThrow(BodyReferenceError);
  });

  it("坏 JSONC 转 BodyReferenceError", () => {
    const { store } = makeStoreWith(makeBody());
    expect(() =>
      resolveProjectBody("{ broken", "assembly.jsonc", store),
    ).toThrow(BodyReferenceError);
  });
});
