/**
 * v2.1-L1 人体库脏腑：模板新建、项目绑定、导入导出闭环、就绪检查。
 * 直接构造 createBodyLibrary（存储用临时库），不启动内核。
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BodyStore } from "../../../src/v2/plugins/loader/body-store.js";
import {
  BodyLibraryError,
  createBodyLibrary,
  type BodyLibraryZang,
} from "../../../src/v2/plugins/loader/body-library.js";
import { importBody } from "../../../src/v2/plugins/loader/body-package.js";
import { createZip } from "../../../src/v2/plugins/loader/zip.js";
import type { BodyManifest } from "../../../src/v2/plugins/loader/body-manifest.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";

const workspaces: TmpWorkspace[] = [];

function makeLibrary(): { library: BodyLibraryZang; store: BodyStore; tmp: TmpWorkspace } {
  const tmp = makeTmpWorkspace();
  workspaces.push(tmp);
  const bodiesRoot = mkdtempSync(join(tmpdir(), "warpcode-lib-"));
  const store = new BodyStore({ bodiesRoot });
  const credentials = new Set(["openai"]);
  const library = createBodyLibrary({
    bodyStore: store,
    assemblyPath: tmp.path(".warpcode/assembly.jsonc"),
    hasCredential: (id) => credentials.has(id),
  });
  return { library, store, tmp };
}

describe("v2.1-L1 bodyLibrary 模板与绑定", () => {
  afterEach(() => {
    while (workspaces.length) workspaces.pop()?.cleanup();
  });

  it("从 empty-body 模板新建：入库且通过拓扑校验", () => {
    const { library, store } = makeLibrary();
    const stored = library.createFromTemplate("empty-body", { name: "my-body", version: "0.1.0" });
    expect(stored.ref).toBe("my-body@0.1.0");

    const list = library.listBodies();
    expect(list.map((b) => b.ref)).toContain("my-body@0.1.0");
    expect(library.readBody("my-body@0.1.0").primaryMeridian).toBe("main");
    expect(store.listBodies()).toHaveLength(1);
  });

  it("未知模板显式报错，不静默产出空人体", () => {
    const { library } = makeLibrary();
    expect(() => library.createFromTemplate("nope", { name: "x", version: "1" })).toThrow(/未知人体模板/);
  });

  it("坏身份被拒（路径穿越名/空版本）", () => {
    const { library } = makeLibrary();
    expect(() => library.createFromTemplate("empty-body", { name: "../x", version: "1" })).toThrow(
      BodyLibraryError,
    );
    expect(() => library.createFromTemplate("empty-body", { name: "x", version: "  " })).toThrow(
      BodyLibraryError,
    );
  });

  it("绑定：往项目 assembly 写引用；currentBinding 读回；悬空引用拒写", () => {
    const { library, tmp: workspace } = makeLibrary();
    library.createFromTemplate("empty-body", { name: "bound", version: "1.0.0" });

    expect(library.currentBinding()).toBeUndefined();
    const result = library.bindWorkspace("bound@1.0.0");
    expect(result).toEqual({ ok: true, ref: "bound@1.0.0" });

    const written = JSON.parse(workspace.read(".warpcode/assembly.jsonc")) as { body: string };
    expect(written).toEqual({ body: "bound@1.0.0" });
    expect(library.currentBinding()).toBe("bound@1.0.0");

    expect(() => library.bindWorkspace("ghost@9.9.9")).toThrow(/不在全局库/);
  });

  it("项目清单是旧三段形态时 currentBinding 返回 undefined（不报错，加载走 legacy 通道）", () => {
    const { library, tmp: workspace } = makeLibrary();
    workspace.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins: [], meridians: [], bindings: [] }));
    expect(library.currentBinding()).toBeUndefined();
  });
});

describe("v2.1-L1 bodyLibrary 导入导出闭环", () => {
  afterEach(() => {
    while (workspaces.length) workspaces.pop()?.cleanup();
  });

  it("导出字节可被导入并落第二个库，清单与文件一致", () => {
    const a = makeLibrary();
    const stored = a.library.createFromTemplate("empty-body", { name: "portable", version: "1.0.0" });
    // 模拟工作室在人体目录里创作了一个插件文件。
    const pluginFile = join(stored.directory, "plugins/demo/plugin.json");
    mkdirSync(join(pluginFile, ".."), { recursive: true });
    writeFileSync(pluginFile, JSON.stringify({ name: "demo" }));

    const archive = a.library.exportArchive("portable@1.0.0");
    // 标准 zip 魔数，系统解压工具可直接打开检查内容。
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);

    const b = makeLibrary();
    const imported = b.library.importArchive(archive);
    expect(imported.ref).toBe("portable@1.0.0");
    const back = b.store.readManifest("portable@1.0.0");
    expect(back.primaryMeridian).toBe("main");
    const restored = join(imported.directory, "plugins/demo/plugin.json");
    expect(existsSync(restored)).toBe(true);
    expect(JSON.parse(readFileSync(restored, "utf8"))).toEqual({ name: "demo" });
  });

  it("含密钥的包导入被拒，库中不留半成品目录", () => {
    const { library, store } = makeLibrary();
    // 用模板造一份清单但改名：intruder 从未入库，失败后库中不应出现它的目录。
    const template = library.readBody(
      library.createFromTemplate("empty-body", { name: "template-holder", version: "1.0.0" }).ref,
    );
    const body: BodyManifest = { ...template, name: "intruder" };
    // 手工拼 zip 绕过导出侧拦截（exportBody 自己也会拒），验证导入侧兜底。
    const archive = createZip([
      { path: "body.jsonc", data: Buffer.from(JSON.stringify(body)) },
      {
        path: "plugins/x/leak.ts",
        data: Buffer.from("const k = 'sk-abcdefghijklmnopqrstuvwxyz123456';"),
      },
    ]);
    expect(() => importBody(archive)).toThrow(/检测到疑似密钥/);
    expect(store.listBodies().map((b) => b.name)).not.toContain("intruder");
  });

  it("就绪检查：requires 的 provider 缺凭证时列出", () => {
    const { library, store } = makeLibrary();
    const stored = library.createFromTemplate("empty-body", { name: "needs-key", version: "1.0.0" });
    const manifest = library.readBody(stored.ref);
    manifest.requires = { providers: ["openai", "deepseek"] };
    // 直接用 store 覆盖写（库的正常创作通道在阶段 7 的工作室，这里只测 readiness）。
    rmSync(stored.directory, { recursive: true, force: true });
    store.saveManifest(manifest);

    // 测试库的 hasCredential 只认 openai。
    expect(library.readiness("needs-key@1.0.0")).toEqual({
      missingProviders: ["deepseek"],
      hasRequirements: true,
    });
  });
});
