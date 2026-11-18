/**
 * 插件文件面路径安全纯函数测试（β3 M1）。
 *
 * 这是 loopback 无鉴权写面的第一道防线，穿越矩阵逐格自动化：
 * 字符串段校验、两段前缀锁定、symlink lstat 拒绝、写入白名单四条线分别钉死。
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import {
  PathEscapeError,
  WRITABLE_EXTENSIONS,
  assertWritablePath,
  decodePluginRelativePath,
  resolvePluginFile,
} from "../../../src/v2/plugins/loader/plugin-paths.js";

describe("v2 plugin-paths 两段锁定", () => {
  let tmp: TmpWorkspace;
  afterEach(() => tmp?.cleanup());

  function pluginsRoot(workspace: TmpWorkspace): string {
    return workspace.path(".warpcode", "plugins");
  }

  it("正常路径保真：空串定位插件目录，普通文件解析到目录内", () => {
    tmp = makeTmpWorkspace();
    const root = pluginsRoot(tmp);
    tmp.writePlugin("demo", { "index.ts": "export {};" });

    const pluginDir = resolvePluginFile(root, "demo", "");
    expect(pluginDir).toBe(join(root, "demo"));

    const file = resolvePluginFile(root, "demo", "client/index.tsx");
    expect(file).toBe(join(root, "demo", "client", "index.tsx"));
    expect(existsSync(file)).toBe(false); // 纯路径函数不做 IO 创建，待新建文件同样可解析。
  });

  it("插件名非法直接拒绝（分隔符、父目录片段），抛清单层原生错误供 HTTP 映 400", () => {
    tmp = makeTmpWorkspace();
    const root = pluginsRoot(tmp);
    // 插件名复用 manifest 的 assertSafePluginName，抛普通 Error（形状错误语义），
    // 不包成 PathEscapeError——400 与 403 在路由层是两条不同的拒绝路径。
    expect(() => resolvePluginFile(root, "a/b", "index.ts")).toThrow(/插件名/);
    expect(() => resolvePluginFile(root, "..", "index.ts")).toThrow(/插件名/);
    expect(() => resolvePluginFile(root, "../escape", "index.ts")).toThrow(/插件名/);
  });

  it("父目录片段与空段被段级校验拒绝", () => {
    tmp = makeTmpWorkspace();
    const root = pluginsRoot(tmp);
    for (const evil of ["../secret.txt", "sub/../../secret.txt", "sub//index.ts", "./index.ts"]) {
      expect(() => resolvePluginFile(root, "demo", evil)).toThrow(PathEscapeError);
    }
  });

  it("绝对路径、盘符、URL scheme、NUL 字符分别拒绝", () => {
    tmp = makeTmpWorkspace();
    const root = pluginsRoot(tmp);
    expect(() => resolvePluginFile(root, "demo", "/etc/passwd")).toThrow(PathEscapeError);
    expect(() => resolvePluginFile(root, "demo", "\\etc\\passwd")).toThrow(PathEscapeError);
    expect(() => resolvePluginFile(root, "demo", "C:\\windows")).toThrow(PathEscapeError);
    expect(() => resolvePluginFile(root, "demo", "file:///etc/passwd")).toThrow(PathEscapeError);
    expect(() => resolvePluginFile(root, "demo", "index\u0000.ts")).toThrow(PathEscapeError);
  });

  it("百分号编码穿越先解码再拦截（%2e%2e 还原后仍是父目录片段）", () => {
    tmp = makeTmpWorkspace();
    const root = pluginsRoot(tmp);
    const decoded = decodePluginRelativePath("%2e%2e%2fsecret.txt");
    expect(decoded).toBe("../secret.txt");
    expect(() => resolvePluginFile(root, "demo", decoded)).toThrow(PathEscapeError);
    // 端到端形态：路由层 decode 与脏腑层 resolve 的组合不给编码穿越留缝。
    expect(() =>
      resolvePluginFile(root, "demo", decodePluginRelativePath("..%2f..%2fsecret")),
    ).toThrow(PathEscapeError);
  });

  it("畸形百分号编码按穿越拒绝", () => {
    expect(() => decodePluginRelativePath("%zz")).toThrow(PathEscapeError);
    expect(() => decodePluginRelativePath("%e2")).toThrow(PathEscapeError);
  });

  it("同名前缀目录无法绕过前缀判定（plugins-evil 不被当作 plugins/evil）", () => {
    tmp = makeTmpWorkspace();
    const root = pluginsRoot(tmp);
    tmp.writePlugin("demo", { "index.ts": "" });
    // 尝试用名字跳出后再经相对路径折回，前缀 + sep 判定必须拦住。
    expect(() => resolvePluginFile(root, "demo", "../demo-evil/x.ts")).toThrow(PathEscapeError);
  });
});

describe("v2 plugin-paths symlink 拒绝", () => {
  let tmp: TmpWorkspace;
  afterEach(() => tmp?.cleanup());

  it("插件目录自身是符号链接时拒绝", () => {
    tmp = makeTmpWorkspace();
    const root = tmp.path(".warpcode", "plugins");
    mkdirSync(root, { recursive: true });
    const realDir = tmp.path("outside-real");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, join(root, "linked"));

    expect(() => resolvePluginFile(root, "linked", "index.ts")).toThrow(/符号链接/);
  });

  it("插件内中间目录软链穿透到外部时拒绝", () => {
    tmp = makeTmpWorkspace();
    const root = tmp.path(".warpcode", "plugins");
    const clientDir = join(root, "demo", "client");
    mkdirSync(clientDir, { recursive: true });
    const outside = tmp.path("outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.ts"), "");
    // client 链接到外部目录，经 client/secret.ts 的解析路径前缀仍在插件目录内，
    // 纯字符串判定会被骗过——lstat 是这里唯一可靠的防线。
    symlinkSync(outside, join(clientDir, "escape"));

    expect(() => resolvePluginFile(root, "demo", "client/escape/secret.ts")).toThrow(
      PathEscapeError,
    );
  });

  it("普通真实目录不被误杀", () => {
    tmp = makeTmpWorkspace();
    const root = tmp.path(".warpcode", "plugins");
    mkdirSync(join(root, "demo", "client"), { recursive: true });
    writeFileSync(join(root, "demo", "client", "index.tsx"), "");
    expect(() => resolvePluginFile(root, "demo", "client/index.tsx")).not.toThrow();
  });
});

describe("v2 plugin-paths 写入白名单", () => {
  it("白名单内扩展名放行，无扩展名与表外类型拒绝", () => {
    for (const ext of WRITABLE_EXTENSIONS) {
      expect(() => assertWritablePath(`src/index${ext}`)).not.toThrow();
    }
    expect(() => assertWritablePath("Makefile")).toThrow(PathEscapeError);
    expect(() => assertWritablePath("src/run.sh")).toThrow(PathEscapeError);
    expect(() => assertWritablePath("src/run.exe")).toThrow(PathEscapeError);
  });

  it("点开头文件与目录一律拒绝（plugin.json 走清单专通道，不经此函数）", () => {
    expect(() => assertWritablePath(".env")).toThrow(PathEscapeError);
    expect(() => assertWritablePath("client/.hidden.ts")).toThrow(PathEscapeError);
  });

  it("目录名里的点不被误判为扩展名", () => {
    // v2.1/ 是目录段，真正扩展名是 .ts，应放行。
    expect(() => assertWritablePath("v2.1/index.ts")).not.toThrow();
  });
});
