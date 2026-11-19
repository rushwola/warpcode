/**
 * v2.1-L1 全局人体库：引用解析、存取、隔离与覆盖保护。
 * 库根经构造参数注入临时目录，不碰真实 ~/.warpcode。
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BodyStore, BodyStoreError, parseBodyRef } from "../../../src/v2/plugins/loader/body-store.js";
import type { BodyManifest } from "../../../src/v2/plugins/loader/body-manifest.js";

function makeBody(overrides: Partial<BodyManifest> = {}): BodyManifest {
  return {
    name: "writer",
    version: "0.1.0",
    primaryMeridian: "main",
    spiritSegment: "think",
    meridians: [{ name: "main", loop: true, slots: ["think"] }],
    plugins: [],
    bindings: [],
    ...overrides,
  };
}

function makeStore(): { store: BodyStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "warpcode-bodies-"));
  return { store: new BodyStore({ bodiesRoot: root }), root };
}

describe("v2.1-L1 parseBodyRef 引用格式", () => {
  it("合法 name@version 解析成功", () => {
    expect(parseBodyRef("writer@1.2.0")).toEqual({ name: "writer", version: "1.2.0" });
  });

  it("缺 @、含路径分隔符、空 version 各自拒绝", () => {
    for (const bad of ["writer", "a@b@c", "a/b@1", "@1", "writer@"]) {
      expect(() => parseBodyRef(bad)).toThrow(BodyStoreError);
    }
  });
});

describe("v2.1-L1 BodyStore 存取", () => {
  it("空库返回空数组；保存后可列出并读回相同清单", () => {
    const { store } = makeStore();
    expect(store.listBodies()).toEqual([]);

    const body = makeBody();
    const stored = store.saveManifest(body);
    expect(stored.ref).toBe("writer@0.1.0");

    const list = store.listBodies();
    expect(list).toHaveLength(1);
    expect(list[0].ref).toBe("writer@0.1.0");
    expect(store.readManifest("writer@0.1.0")).toEqual(body);
  });

  it("同名同版本重复保存被拒绝，改版本号可共存", () => {
    const { store } = makeStore();
    store.saveManifest(makeBody());
    expect(() => store.saveManifest(makeBody())).toThrow(/已存在/);

    const v2 = makeBody({ version: "0.2.0" });
    store.saveManifest(v2);
    expect(store.listBodies().map((b) => b.ref)).toEqual(["writer@0.1.0", "writer@0.2.0"]);
  });

  it("resolve 缺失引用报 not_found，引导导入而非静默回退", () => {
    const { store } = makeStore();
    expect(() => store.resolve("ghost@1.0.0")).toThrow(/不在全局库/);
  });

  it("删除后库恢复为空；删除不存在的人体抛错（与 resolve 同源）", () => {
    const { store } = makeStore();
    store.saveManifest(makeBody());
    store.deleteBody("writer@0.1.0");
    expect(store.listBodies()).toEqual([]);
    expect(() => store.deleteBody("writer@0.1.0")).toThrow(BodyStoreError);
  });

  it("库内出现非 name@version 目录时 loud 报错，不静默忽略", () => {
    const { store, root } = makeStore();
    mkdirSync(join(root, "not-a-body"));
    expect(() => store.listBodies()).toThrow(/非标准目录/);
  });

  it("坏 JSONC 清单转 BodyStoreError 而非裸 SyntaxError", () => {
    const { store, root } = makeStore();
    const dir = join(root, "broken@1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "body.jsonc"), "{ not valid");
    expect(() => store.readManifest("broken@1")).toThrow(BodyStoreError);
  });

  it("两个 store 实例指向不同库根，互不影响（工作区隔离）", () => {
    const a = makeStore();
    const b = makeStore();
    a.store.saveManifest(makeBody());
    expect(a.store.listBodies()).toHaveLength(1);
    expect(b.store.listBodies()).toHaveLength(0);
  });
});
