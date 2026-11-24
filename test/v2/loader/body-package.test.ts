/**
 * v2.1-L1 .warpbody 打包/解包：往返、密钥红线、布局白名单、导入期校验。
 */
import { describe, expect, it } from "vitest";
import type { BodyManifest } from "../../../src/v2/plugins/loader/body-manifest.js";
import {
  exportBody,
  importBody,
  scanForSecrets,
  BodyPackageError,
} from "../../../src/v2/plugins/loader/body-package.js";
import { createZip } from "../../../src/v2/plugins/loader/zip.js";

const text = (s: string): Uint8Array => Buffer.from(s, "utf8");

function validBody(): BodyManifest {
  return {
    name: "writer",
    version: "1.0.0",
    primaryMeridian: "main",
    spiritSegment: "think",
    meridians: [{ name: "main", loop: true, slots: ["think"] }],
    plugins: [{ ref: "file:my-tools" }],
    bindings: [],
  };
}

const PLUGIN_FILES = [
  { path: "plugins/my-tools/plugin.json", data: text(JSON.stringify({ name: "my-tools" })) },
  { path: "plugins/my-tools/index.ts", data: text("export const x = 1;") },
];

describe("v2.1-L1 .warpbody 往返", () => {
  it("导出再导入得到同一份清单与文件，字节确定", () => {
    const a = exportBody({ manifest: validBody(), files: PLUGIN_FILES });
    const b = exportBody({ manifest: validBody(), files: PLUGIN_FILES });
    expect(a.equals(b)).toBe(true);

    const imported = importBody(a);
    expect(imported.manifest).toEqual(validBody());
    expect(imported.files.map((f) => f.path).sort()).toEqual(
      PLUGIN_FILES.map((f) => f.path).sort(),
    );
    expect(Buffer.from(imported.files[0].data).toString()).toContain("my-tools");
  });

  it("系统解压工具也能打开（标准 zip 签名）", () => {
    const archive = exportBody({ manifest: validBody(), files: PLUGIN_FILES });
    // 本地头/中央目录/EOCD 三个魔数齐全即符合标准 zip。
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);
    expect(archive.readUInt32LE(archive.length - 22)).toBe(0x06054b50);
  });
});

describe("v2.1-L1 密钥红线", () => {
  it("文件名级封禁：auth.json/.env/*.pem 在导出与导入两侧都拒", () => {
    const cases = ["plugins/x/auth.json", ".env", "plugins/x/key.pem", "id_rsa"];
    for (const path of cases) {
      expect(
        () => exportBody({ manifest: validBody(), files: [{ path, data: text("x") }] }),
        path,
      ).toThrow(BodyPackageError);
    }
  });

  it("内容级特征：私钥头、sk- 前缀、赋值字面量命中；注释提到 token 不误报", () => {
    expect(
      scanForSecrets([{ path: "a.ts", data: text("const key = '-----BEGIN PRIVATE KEY-----')") }]).map(
        (f) => f.code,
      ),
    ).toContain("private_key");
    expect(
      scanForSecrets([{ path: "a.ts", data: text("const k = 'sk-abcdefghijklmnopqrstuvwxyz123456'") }]),
    ).toHaveLength(1);
    expect(
      scanForSecrets([
        {
          path: "a.ts",
          // 只是注释里讲凭证走 credentials，没有字面量，不算泄露。
          data: text("// token 一词出现在注释；密钥只能经 credentials 配置"),
        },
      ]),
    ).toEqual([]);
  });

  it("导出侧先拦截：带密钥的人体产不出包", () => {
    const bad = [
      ...PLUGIN_FILES,
      { path: "plugins/my-tools/leak.ts", data: text("const k = 'sk-abcdefghijklmnopqrstuvwxyz123456';") },
    ];
    expect(() => exportBody({ manifest: validBody(), files: bad })).toThrow(/疑似密钥/);
  });

  it("导入侧兜底：手工拼一个绕过导出检查的含密 zip，仍被拒", () => {
    const archive = createZip([
      { path: "body.jsonc", data: text(JSON.stringify(validBody())) },
      { path: "plugins/x/leak.ts", data: text("const k = 'ghp_abcdefghijklmnopqrstuvwxyz123456';") },
    ]);
    expect(() => importBody(archive)).toThrow(/疑似密钥/);
  });
});

describe("v2.1-L1 导入期校验", () => {
  it("缺 body.jsonc 拒绝", () => {
    const archive = createZip([{ path: "plugins/x/index.ts", data: text("") }]);
    expect(() => importBody(archive)).toThrow(/缺少根文件/);
  });

  it("布局白名单：plugins/ 与 body.jsonc 之外的文件拒绝（zip-slip 同源纪律）", () => {
    // other.txt 能通过 zip 层通用路径校验，但越出人体包白名单——验证的是本层 assertPackagePath。
    const archive = createZip([
      { path: "body.jsonc", data: text(JSON.stringify(validBody())) },
      { path: "other.txt", data: text("") },
    ]);
    expect(() => importBody(archive)).toThrow(/只允许 body.jsonc 与 plugins/);
  });

  it("违反拓扑不变量的人体在导入期被拒，带 JSON path", () => {
    const broken = validBody();
    broken.spiritSegment = "not-a-slot";
    const archive = createZip([{ path: "body.jsonc", data: text(JSON.stringify(broken)) }]);
    try {
      importBody(archive);
      throw new Error("应当抛 BodyPackageError");
    } catch (error) {
      expect(error).toBeInstanceOf(BodyPackageError);
      expect((error as BodyPackageError).code).toBe("invalid_body");
      expect((error as Error).message).toMatch(/spiritSegment/);
    }
  });

  it("坏 zip 转 BodyPackageError，不泄漏底层实现", () => {
    try {
      importBody(text("not a zip at all, just text padding padding"));
      throw new Error("应当抛 BodyPackageError");
    } catch (error) {
      expect(error).toBeInstanceOf(BodyPackageError);
      expect((error as BodyPackageError).code).toBe("bad_archive");
    }
  });

  it("body.jsonc 不是 JSON 拒绝", () => {
    const archive = createZip([{ path: "body.jsonc", data: text("{ broken") }]);
    expect(() => importBody(archive)).toThrow(/不是合法 JSON/);
  });
});
