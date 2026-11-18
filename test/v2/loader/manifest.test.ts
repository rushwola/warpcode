/**
 * 两份清单的严格手写校验：plugin.json（纯 JSON）、assembly.jsonc（JSONC）。
 * 重点是"未知字段带 JSON 路径 loud fail"与安全插件名，防 typo 静默与路径穿越。
 */
import { describe, expect, it } from "vitest";
import {
  assertSafePluginName,
  parseAssemblyManifest,
  parsePluginManifest,
  parseRef,
} from "../../../src/v2/plugins/loader/manifest.js";

describe("v2 loader manifest plugin.json 校验", () => {
  it("最小合法清单：缺省字段不报错，name 原样返回", () => {
    const manifest = parsePluginManifest(JSON.stringify({ name: "my-needles" }));
    expect(manifest).toEqual({ name: "my-needles" });
  });

  it("全字段合法清单", () => {
    const manifest = parsePluginManifest(
      JSON.stringify({
        name: "my-needles",
        version: "0.1.0",
        entry: "main.ts",
        description: "追踪针",
      }),
    );
    expect(manifest.entry).toBe("main.ts");
    expect(manifest.description).toBe("追踪针");
  });

  it("β3 clientEntry 合法值被解析，缺省时字段不存在", () => {
    const withClient = parsePluginManifest(
      JSON.stringify({ name: "demo-ui", entry: "index.ts", clientEntry: "client/index.tsx" }),
    );
    expect(withClient.clientEntry).toBe("client/index.tsx");

    const hostOnly = parsePluginManifest(JSON.stringify({ name: "demo-needle" }));
    expect(hostOnly.clientEntry).toBeUndefined();
  });

  it("β3 clientEntry 非字符串报错（严格校验不弱于既有字段）", () => {
    expect(() =>
      parsePluginManifest(JSON.stringify({ name: "x", clientEntry: 42 })),
    ).toThrow(/plugin\.json\.clientEntry.*非空字符串/);
  });

  it("注释非法：纯 JSON 解析器拒绝 // 注释", () => {
    expect(() => parsePluginManifest(`{ // 注释\n"name": "x" }`)).toThrow(/JSON 语法错误/);
  });

  it("未知字段报错且带 JSON 路径与合法字段清单", () => {
    expect(() => parsePluginManifest(JSON.stringify({ name: "x", entyr: "i.ts" }))).toThrow(
      /plugin\.json\.entyr.*未知字段/,
    );
  });

  it("name 缺失/非字符串/空串分别报错", () => {
    expect(() => parsePluginManifest("{}")).toThrow(/plugin\.json\.name/);
    expect(() => parsePluginManifest(JSON.stringify({ name: 1 }))).toThrow(/非空字符串/);
    expect(() => parsePluginManifest(JSON.stringify({ name: "" }))).toThrow(/非空字符串/);
  });

  it("顶层非对象报错", () => {
    expect(() => parsePluginManifest("[]")).toThrow(/plugin\.json 必须是对象/);
  });

  it("不安全的插件名被拒绝", () => {
    expect(() => parsePluginManifest(JSON.stringify({ name: "../escape" }))).toThrow(/插件名/);
    expect(() => parsePluginManifest(JSON.stringify({ name: "a/b" }))).toThrow(/插件名/);
  });
});

describe("v2 loader manifest parseRef 与安全名", () => {
  it("builtin/file 两前缀正确分流", () => {
    expect(parseRef("builtin:core-zang", "ref")).toEqual({ kind: "builtin", name: "core-zang" });
    expect(parseRef("file:my.needles-v2", "ref")).toEqual({ kind: "file", name: "my.needles-v2" });
  });

  it("无前缀分隔符/非法来源/不安全名字分别报错", () => {
    expect(() => parseRef("core-zang", "ref")).toThrow(/builtin:<id>/);
    expect(() => parseRef("http:x", "ref")).toThrow(/只允许 builtin\/file/);
    expect(() => parseRef("file:../x", "ref")).toThrow(/插件名/);
  });

  it("assertSafePluginName 直接调用的边界样例", () => {
    expect(() => assertSafePluginName("a1._-x", "p")).not.toThrow();
    expect(() => assertSafePluginName(".hidden", "p")).toThrow(/插件名/);
    expect(() => assertSafePluginName("..", "p")).toThrow(/插件名/);
    expect(() => assertSafePluginName("a/b", "p")).toThrow(/插件名/);
  });
});

describe("v2 loader manifest assembly.jsonc 校验", () => {
  it("JSONC 合法：注释与尾逗号容忍，enabled/config 透传", () => {
    const text = `{
      // 行内注释
      "plugins": [
        { "ref": "builtin:base", "enabled": true },
        { "ref": "file:x", "enabled": false, "config": { "k": 1 } }, // 尾逗号前注释
      ],
    }`;
    const manifest = parseAssemblyManifest(text);
    expect(manifest.plugins).toHaveLength(2);
    expect(manifest.plugins[1].enabled).toBe(false);
    expect(manifest.plugins[1].config).toEqual({ k: 1 });
  });

  it("语法错误给出行列号", () => {
    expect(() => parseAssemblyManifest(`{ "plugins": [ }`)).toThrow(/assembly\.jsonc:\d+:\d+/);
  });

  it("plugins 缺失或不是数组报错", () => {
    expect(() => parseAssemblyManifest("{}")).toThrow(/plugins 必须是数组/);
    expect(() => parseAssemblyManifest(JSON.stringify({ plugins: {} }))).toThrow(/plugins 必须是数组/);
  });

  it("条目未知字段带数组路径报错", () => {
    const text = JSON.stringify({ plugins: [{ ref: "builtin:base", enabld: true }] });
    expect(() => parseAssemblyManifest(text)).toThrow(/plugins\[0\]\.enabld.*未知字段/);
  });

  it("顶层未知字段报错（α2 只允许 plugins）", () => {
    const text = JSON.stringify({ plugins: [], meridians: {} });
    expect(() => parseAssemblyManifest(text)).toThrow(/meridians.*未知字段/);
  });

  it("enabled 非布尔、config 非对象、ref 非法分别报错", () => {
    expect(() =>
      parseAssemblyManifest(JSON.stringify({ plugins: [{ ref: "builtin:base", enabled: "yes" }] })),
    ).toThrow(/enabled 必须是布尔值/);
    expect(() =>
      parseAssemblyManifest(JSON.stringify({ plugins: [{ ref: "builtin:base", config: null }] })),
    ).toThrow(/config 必须是对象/);
    expect(() =>
      parseAssemblyManifest(JSON.stringify({ plugins: [{ ref: "base" }] })),
    ).toThrow(/builtin:<id>/);
  });

  it("sourceLabel 自定义时出现在错误消息里", () => {
    expect(() => parseAssemblyManifest("{}", "custom.assembly.jsonc")).toThrow(/custom\.assembly\.jsonc/);
  });
});
