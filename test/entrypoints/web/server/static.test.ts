/**
 * 静态资源解析单测（β2 M2a）。
 *
 * createStaticServer 的 distDir 测试缝让本文件不必在源码树里真建 client/dist：
 * 每个用例拿 mkdtemp 临时目录当产物根，验证 file/fallback/forbidden/notBuilt
 * 四种解析结果与 MIME 判定。穿越防护是安全断言重点——编码/非编码两条路径都要打。
 */
import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createStaticServer } from "../../../../src/entrypoints/web/server/static.js";

/** 造一个临时 dist 根，返回目录与清理函数。 */
function makeDist(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "warpcode-static-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("v2 web static 静态面解析", () => {
  it("dist 目录不存在：任何路径都回 notBuilt 提示页（server 仍可独立服务 API）", () => {
    const tmp = makeDist();
    try {
      const missing = join(tmp.dir, "never-built");
      const server = createStaticServer({ distDir: missing });
      const root = server.resolve("/");
      const deep = server.resolve("/some/deep/route");
      expect(root.kind).toBe("notBuilt");
      expect(deep.kind).toBe("notBuilt");
      if (root.kind === "notBuilt") {
        expect(root.html).toContain("npm run build:web");
      }
      expect(existsSync(missing)).toBe(false);
    } finally {
      tmp.cleanup();
    }
  });

  it("命中真实文件：返回 file 与按后缀的 MIME", () => {
    const tmp = makeDist();
    try {
      writeFileSync(join(tmp.dir, "index.html"), "<html></html>");
      mkdirSync(join(tmp.dir, "assets"));
      writeFileSync(join(tmp.dir, "assets", "app.js"), "export {};");
      writeFileSync(join(tmp.dir, "assets", "app.css"), "body{}");
      const server = createStaticServer({ distDir: tmp.dir });

      const html = server.resolve("/index.html");
      const js = server.resolve("/assets/app.js");
      const css = server.resolve("/assets/app.css");
      expect(html).toMatchObject({ kind: "file", mime: "text/html; charset=utf-8" });
      expect(js).toMatchObject({ kind: "file", mime: "text/javascript; charset=utf-8" });
      expect(css).toMatchObject({ kind: "file", mime: "text/css; charset=utf-8" });
    } finally {
      tmp.cleanup();
    }
  });

  it("未知路径回退 index.html（SPA fallback），保留 html MIME", () => {
    const tmp = makeDist();
    try {
      writeFileSync(join(tmp.dir, "index.html"), "<html></html>");
      const server = createStaticServer({ distDir: tmp.dir });

      const resolution = server.resolve("/chat/turn-42");
      expect(resolution.kind).toBe("fallback");
      if (resolution.kind === "fallback") {
        expect(resolution.absolutePath).toBe(join(tmp.dir, "index.html"));
        expect(resolution.mime).toBe("text/html; charset=utf-8");
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("dist 存在但 index.html 缺失：fallback 路径降级为 notBuilt（构建不完整的自解释页面）", () => {
    const tmp = makeDist();
    try {
      mkdirSync(join(tmp.dir, "assets"));
      writeFileSync(join(tmp.dir, "assets", "app.js"), "export {};");
      const server = createStaticServer({ distDir: tmp.dir });

      // 文件命中不受影响；未知路径因 index.html 缺失回 notBuilt 而不是 ENOENT。
      expect(server.resolve("/assets/app.js").kind).toBe("file");
      expect(server.resolve("/anything").kind).toBe("notBuilt");
    } finally {
      tmp.cleanup();
    }
  });

  it("目录穿越（明文 ../）拒绝为 forbidden，不允许读到 dist 之外", () => {
    const tmp = makeDist();
    try {
      writeFileSync(join(tmp.dir, "index.html"), "<html></html>");
      const server = createStaticServer({ distDir: tmp.dir });

      expect(server.resolve("/../etc/passwd").kind).toBe("forbidden");
      expect(server.resolve("/assets/../../outside.txt").kind).toBe("forbidden");
    } finally {
      tmp.cleanup();
    }
  });

  it("编码穿越（%2e%2e%2f 等）先解码再判前缀，同样 forbidden", () => {
    const tmp = makeDist();
    try {
      writeFileSync(join(tmp.dir, "index.html"), "<html></html>");
      const server = createStaticServer({ distDir: tmp.dir });

      expect(server.resolve("/%2e%2e/%2e%2e/etc/passwd").kind).toBe("forbidden");
      expect(server.resolve("/%2e%2e%2f%2e%2e%2fetc/passwd").kind).toBe("forbidden");
      // 畸形百分号编码：decodeURIComponent 抛错，按穿越同等级别拒绝。
      expect(server.resolve("/%E0%A4%A").kind).toBe("forbidden");
    } finally {
      tmp.cleanup();
    }
  });

  it("前缀同名目录（distDir-evil）不能借 startsWith 字符串前缀绕过", () => {
    const tmp = makeDist();
    try {
      writeFileSync(join(tmp.dir, "index.html"), "<html></html>");
      const server = createStaticServer({ distDir: tmp.dir });
      // 兄弟目录 <distDir>-evil：若判定只做字符串 startsWith 而不补路径分隔符就会误放行。
      // 经 ../ 真穿越访问：resolve 后落在 distDir 之外，必须 forbidden。
      const evilPath = `/../${basename(tmp.dir)}-evil/secret.txt`;
      expect(server.resolve(evilPath).kind).toBe("forbidden");
    } finally {
      tmp.cleanup();
    }
  });

  it("未知后缀按 octet-stream 处理，不臆造 MIME", () => {
    const tmp = makeDist();
    try {
      writeFileSync(join(tmp.dir, "blob.xyz"), "data");
      const server = createStaticServer({ distDir: tmp.dir });
      const resolution = server.resolve("/blob.xyz");
      expect(resolution.kind).toBe("file");
      if (resolution.kind === "file") {
        expect(resolution.mime).toBe("application/octet-stream");
      }
    } finally {
      tmp.cleanup();
    }
  });
});
