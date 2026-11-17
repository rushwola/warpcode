/**
 * 静态资源托管（β2 web server 的静态面）。
 *
 * 职责刻意做小：把 GET 非 /api、/events 的路径映射到 client/dist 下的文件，
 * 三件安全/降级事务集中在本文件，http-routes 只做路由分派：
 *
 * 1. 目录穿越防护：URL 路径经 path.resolve 前缀校验，任何逃出 client/dist 的
 *    请求（编码后的 ../、绝对路径片段）一律 404，不依赖 normalize 后的字符串 includes；
 * 2. SPA fallback：未命中的非文件路径回退 index.html（β2 无路由库，实际只有一个页面，
 *    fallback 是给深链/刷新留的正确语义）；
 * 3. 未构建提示页：client/dist 不存在时 server 仍可独立服务符合性测试，浏览器访问 /
 *    得到"先跑 npm run build:web"的自解释页面而不是 ENOENT 堆栈。
 *
 * import.meta.url 锚定：tsx 跑源码与 tsc 产物跑 dist 两种布局下都能定位到
 * client/dist——源码布局里它在 src/entrypoints/web/client/dist，产物布局里在
 * dist/entrypoints/web/client/dist，相对本文件的层级相同。
 */
import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** 极简 MIME 表：只覆盖 Vite 产物实际会出现的后缀，其余按 octet-stream 下载处理。 */
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

/** 静态请求的解析结果：发文件 / 回退入口 / 未构建提示 / 穿越拒绝。 */
export type StaticResolution =
  | { kind: "file"; absolutePath: string; mime: string }
  | { kind: "fallback"; absolutePath: string; mime: string }
  | { kind: "notBuilt"; html: string }
  | { kind: "forbidden" };

export interface StaticServer {
  /** client/dist 的绝对路径（测试与提示页文案共用）。 */
  readonly distDir: string;
  /** 解析一个 URL pathname；纯函数式判定，不做 IO 写入。 */
  resolve(pathname: string): StaticResolution;
}

/** 未构建提示页：明确告诉用户下一步命令，不暴露任何磁盘路径细节。 */
function renderNotBuiltPage(): string {
  return [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Warpcode β2 · 客户端未构建</title>",
    "<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:12vh auto;padding:0 1.5rem;line-height:1.7;color:#1f2328}",
    "code{background:#f3f4f6;padding:.15rem .4rem;border-radius:4px}",
    ".card{border:1px solid #d0d7de;border-radius:8px;padding:1.25rem 1.5rem}</style></head><body>",
    '<div class="card"><h2>Warpcode β2 web 客户端尚未构建</h2>',
    "<p>server 已在运行（/health 与 /api 可用），但浏览器客户端产物缺失。</p>",
    "<p>在工作区执行：<code>npm run build:web</code>，然后刷新本页。</p>",
    "<p>开发期也可以用 <code>npm run dev:web</code> 启动 Vite dev server（自动代理 /api 与 /events）。</p>",
    "</div></body></html>",
  ].join("");
}

export interface CreateStaticServerOptions {
  /**
   * 测试缝：覆盖 client/dist 锚定路径。生产永远不传——import.meta.url 锚定保证
   * tsx 源码与 tsc 产物两种布局都指向真实 Vite 产物目录；测试用临时目录驱动
   * file/fallback/forbidden 分支，不必在源码树里真建一份 client/dist。
   */
  distDir?: string;
}

export function createStaticServer(options: CreateStaticServerOptions = {}): StaticServer {
  const here = fileURLToPath(new URL(".", import.meta.url));
  // server/ 与 client/ 平级；dist 是 Vite 的固定产物目录名。
  const distDir = options.distDir ?? resolve(here, "..", "client", "dist");
  const notBuiltHtml = renderNotBuiltPage();

  function mimeOf(absolutePath: string): string {
    const dot = absolutePath.lastIndexOf(".");
    if (dot < 0) return "application/octet-stream";
    return MIME_TYPES[absolutePath.slice(dot)] ?? "application/octet-stream";
  }

  return {
    distDir,

    resolve(pathname) {
      // 未构建：所有静态面统一提示页，但 /health、/api 由上层路由先行拦截不受影响。
      if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
        return { kind: "notBuilt", html: notBuiltHtml };
      }

      // decodeURIComponent 放在前缀校验之前：%2e%2e%2f 这类编码穿越必须先还原才防得住。
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        // 畸形百分号编码：当作穿越拒绝处理，不回 400 页面细节。
        return { kind: "forbidden" };
      }

      // 剥掉开头的 / 再 resolve：join 会把绝对路径片段当根路径，先归一为相对片段。
      const relativePath = decoded.split("?")[0].replace(/^\/+/, "");
      const absolutePath = resolve(distDir, relativePath);

      // 唯一可信的穿越判定：解析结果必须仍在 distDir 之内（含 distDir 本身）。
      // 末尾补 sep 防止 distDir-evil 这种前缀同名目录绕过。
      const inside =
        absolutePath === distDir || absolutePath.startsWith(distDir + sep);
      if (!inside) return { kind: "forbidden" };

      if (existsSync(absolutePath) && statSync(absolutePath).isFile()) {
        return { kind: "file", absolutePath, mime: mimeOf(absolutePath) };
      }

      // SPA fallback：未知路径回入口页；入口页自身缺失说明构建不完整，同样按未构建提示。
      const indexFile = join(distDir, "index.html");
      if (!existsSync(indexFile)) return { kind: "notBuilt", html: notBuiltHtml };
      return { kind: "fallback", absolutePath: indexFile, mime: MIME_TYPES[".html"] };
    },
  };
}
