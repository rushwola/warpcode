/**
 * 插件文件面 REST 路由（β3）：浏览器工作室的七路由（spec §4.2）。
 *
 * 本文件是两层防御的外层：HTTP 形状/方法/body 上限/Origin 围栏/URL 解码在这里收口，
 * 内层是 pluginWorkspace 脏腑（每个方法再过一次 plugin-paths 纯函数）。
 * 路由不持有任何文件逻辑——所有操作转发 runtime 门面，按 error.name 映状态码。
 *
 * 路由前缀（与指令通道 /api/commands 并列，Vite 经单一 /api 代理规则覆盖）：
 *   GET    /api/plugin-files?plugin=<name>        列目录树
 *   GET    /api/plugin-files/<name>/<rest...>      读单文件
 *   PUT    /api/plugin-files/<name>/<rest...>      写单文件（body {content}）
 *   DELETE /api/plugin-files/<name>/<rest...>      删单文件
 *   GET    /api/plugins[?effective=1]              装配名录（工作室文件树的插件目录，偏差 5；
 *                                                  effective=1 含隐式默认人体，条目带 implicit）
 *   POST   /api/plugins                            脚手架（body {name,template}，201）
 *   DELETE /api/plugins/<name>                     删整个插件（挂载态 409）
 *   GET    /api/plugin-artifacts/<name>/client     client 构件 HTML 外壳（沙箱响应头）
 */
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_PLUGIN_FILE_BYTES, type V2PluginWorkspace } from "../../../v2/runtime/index.js";
import {
  isAllowedOrigin,
  mapWorkspaceError,
  readLimitedBody,
  sendError,
  sendJson,
  type BodyErrorFactory,
} from "./http-util.js";

/**
 * 沙箱 iframe 外壳文档的 CSP：第二道封网（第一道是 iframe 的 sandbox 属性）。
 * frame-ancestors 不能用 'none'——本文档的存在目的就是被宿主页面内嵌，'none' 会连
 * 自己的 iframe 一起拒绝；端口在路由构造期已知，按 loopback 三形态精确列白名单，
 * 其他任何 origin（含恶意 DNS rebinding 域名）的内嵌都被浏览器拦在导航阶段。
 */
function artifactCsp(port: number): string {
  const ancestors = [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ].join(" ");
  return (
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; " +
    `img-src data:; font-src data:; connect-src 'none'; frame-ancestors ${ancestors}`
  );
}

/**
 * 把 client bundle 包成可执行的 HTML 外壳文档。
 *
 * 浏览器对 text/javascript 资源的直接导航（含 iframe src）是把源码当纯文本渲染进
 * <pre>，脚本根本不执行——因此 iframe 的 src 虽仍是本路由，返回的必须是 text/html
 * 文档，bundle 以内联 module 脚本落地（对规格 §7.3"JS 流"字面措辞的偏差，登记于
 * β3 dogfood）。单文件内联也让 connect-src 'none' 封网下不需要第二个子资源请求。
 */
function renderArtifactShell(pluginName: string, bundle: string): string {
  // HTML 脚本元素在词法层遇 </script> 即闭合（大小写不敏感，与 JS 语法无关）；
  // 转义成 <\/script 在字符串/正则/注释里都保持原语义（\/ 与 / 等价），是标准消毒法。
  const safeBundle = bundle.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${pluginName} · client 半沙箱</title>
</head>
<body>
<script type="module">
${safeBundle}
</script>
</body>
</html>
`;
}

/** 按指定名字造普通 Error：server 半不能 import loader 内部错误类，按 name 字符串对齐映射表。 */
function namedError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

/** 文件面 body 错误工厂：超限映 413，空/坏 JSON 映 400。 */
const FILE_BODY_ERRORS: BodyErrorFactory = {
  limitExceeded: (message) => namedError("PluginPayloadTooLargeError", message),
  empty: (message) => namedError("PluginFileShapeError", message),
  invalidJson: (message) => namedError("PluginFileShapeError", message),
};

/** 百分号解码；畸形编码按穿越拒绝（与 plugin-paths 的 decodePluginRelativePath 同语义）。 */
function decodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

export interface PluginFilesRouterDeps {
  /** Host/Origin 白名单按实际监听端口构造。 */
  port: number;
  /** runtime barrel 给出的 async 文件面门面（server 看不见 loader 内部）。 */
  pluginWorkspace: V2PluginWorkspace;
}

/**
 * 构造文件面路由处理器。返回 true 表示请求归属本路由且已响应；
 * false 表示不在 /api 插件前缀内，交回 http-routes 继续走指令/静态分派。
 */
export function createPluginFilesRouter(deps: PluginFilesRouterDeps) {
  const { pluginWorkspace, port } = deps;

  /** 统一捕获：脏腑抛什么错都按名字映状态码，错误体不含堆栈与磁盘绝对路径。 */
  async function guard(res: ServerResponse, action: () => Promise<void>): Promise<boolean> {
    try {
      await action();
    } catch (error) {
      sendError(res, mapWorkspaceError(error), error);
    }
    return true;
  }

  /**
   * 六条数据路由的 Origin 围栏：无 Origin（curl/Node）放行；非法 Origin 立刻发 403。
   * 返回 true 表示已响应、调用方应直接返回——裸 return 会让请求悬挂到客户端超时。
   */
  function rejectIfBadOrigin(req: IncomingMessage, res: ServerResponse): boolean {
    if (isAllowedOrigin(req.headers.origin, port)) return false;
    sendError(res, 403, new Error("Origin 不在 loopback 白名单内"));
    return true;
  }

  return async function pluginFilesRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const { pathname } = url;

    // —— 列目录树：GET /api/plugin-files?plugin=<name> ——
    if (pathname === "/api/plugin-files") {
      if (req.method !== "GET") {
        sendError(res, 405, new Error("仅支持 GET"));
        return true;
      }
      if (rejectIfBadOrigin(req, res)) return true;
      const name = url.searchParams.get("plugin");
      if (!name) {
        sendError(res, 400, namedError("PluginFileShapeError", "缺少 plugin 查询参数"));
        return true;
      }
      return guard(res, async () => {
        const nodes = await pluginWorkspace.listFiles(name);
        sendJson(res, 200, { plugin: name, files: nodes });
      });
    }

    // —— 单文件读/写/删：/api/plugin-files/<name>/<rest...> ——
    if (pathname.startsWith("/api/plugin-files/")) {
      if (rejectIfBadOrigin(req, res)) return true;
      const remainder = pathname.slice("/api/plugin-files/".length);
      const slash = remainder.indexOf("/");
      if (slash < 0) {
        // 只有名字没有文件路径：列树走查询参数形态，本形态不合法。
        sendError(res, 400, namedError("PluginFileShapeError", "缺少插件内相对路径"));
        return true;
      }
      const rawName = remainder.slice(0, slash);
      const rawRest = remainder.slice(slash + 1);
      const name = decodeSegment(rawName);
      const rel = decodeSegment(rawRest);
      if (name === undefined || rel === undefined || rel === "") {
        sendError(res, 403, namedError("PathEscapeError", "畸形百分号编码或空路径段"));
        return true;
      }

      if (req.method === "GET") {
        return guard(res, async () => {
          const file = await pluginWorkspace.readFile(name, rel);
          sendJson(res, 200, file);
        });
      }
      if (req.method === "DELETE") {
        return guard(res, async () => {
          const result = await pluginWorkspace.deleteFile(name, rel);
          sendJson(res, 200, result);
        });
      }
      if (req.method === "PUT") {
        return guard(res, async () => {
          // body 上限是文件面自己的 1 MiB（独立于指令通道的 1MB 常量，各自注释用途）。
          const parsed = await readLimitedBody(req, MAX_PLUGIN_FILE_BYTES, FILE_BODY_ERRORS);
          if (
            typeof parsed !== "object" ||
            parsed === null ||
            typeof (parsed as { content?: unknown }).content !== "string"
          ) {
            throw namedError("PluginFileShapeError", "请求体必须是 {content: string} 形状");
          }
          const content = (parsed as { content: string }).content;
          const result = await pluginWorkspace.writeFile(name, rel, content);
          sendJson(res, 200, result);
        });
      }
      sendError(res, 405, new Error("插件文件面仅支持 GET/PUT/DELETE"));
      return true;
    }

    // —— 装配名录 / 脚手架：/api/plugins 集合资源（GET 读名录，POST 创建）——
    if (pathname === "/api/plugins") {
      if (req.method === "GET") {
        // 偏差 5：规格七路由表只列了 POST，集合读是工作室文件树枚举插件的唯一通道，
        // 与 POST 同资源复用路径而非发明第八个路径前缀；围栏与其余六条数据路由同纪律。
        if (rejectIfBadOrigin(req, res)) return true;
        return guard(res, async () => {
          // effective=1 返回加载器视角的有效装配（无清单时回退默认人体，条目带
          // implicit 标记）；缺省形状保持裸清单语义不变，装配树的未挂载行仍消费它。
          const effective = url.searchParams.get("effective") === "1";
          const plugins = effective
            ? await pluginWorkspace.listEffectiveAssembly()
            : await pluginWorkspace.listAssembly();
          sendJson(res, 200, { plugins });
        });
      }
      if (req.method !== "POST") {
        sendError(res, 405, new Error("仅支持 GET/POST"));
        return true;
      }
      if (rejectIfBadOrigin(req, res)) return true;
      return guard(res, async () => {
        const parsed = await readLimitedBody(req, MAX_PLUGIN_FILE_BYTES, FILE_BODY_ERRORS);
        const candidate = parsed as { name?: unknown; template?: unknown };
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          typeof candidate.name !== "string" ||
          typeof candidate.template !== "string"
        ) {
          throw namedError(
            "PluginFileShapeError",
            "请求体必须是 {name: string, template: string} 形状",
          );
        }
        // 201 Created：服务端模板落盘并追加装配条目，是资源创建语义。
        const result = await pluginWorkspace.scaffold(candidate.name, candidate.template);
        sendJson(res, 201, result);
      });
    }

    // —— 草稿枚举（β4.0）：GET /api/plugins/drafts ——
    if (pathname === "/api/plugins/drafts") {
      if (req.method !== "GET") {
        sendError(res, 405, new Error("仅支持 GET"));
        return true;
      }
      if (rejectIfBadOrigin(req, res)) return true;
      return guard(res, async () => {
        const drafts = await pluginWorkspace.listDraftPlugins();
        sendJson(res, 200, { drafts });
      });
    }

    // —— 原始清单三段（β4 画布回填）：GET /api/plugins/manifest ——
    if (pathname === "/api/plugins/manifest") {
      if (req.method !== "GET") {
        sendError(res, 405, new Error("仅支持 GET"));
        return true;
      }
      if (rejectIfBadOrigin(req, res)) return true;
      return guard(res, async () => {
        const manifest = await pluginWorkspace.readAssemblyManifest();
        sendJson(res, 200, { manifest });
      });
    }

    // —— 删整个插件：DELETE /api/plugins/<name> ——
    if (pathname.startsWith("/api/plugins/")) {
      if (req.method !== "DELETE") {
        sendError(res, 405, new Error("仅支持 DELETE"));
        return true;
      }
      if (rejectIfBadOrigin(req, res)) return true;
      const rawName = pathname.slice("/api/plugins/".length);
      // 多余路径段不属于任何合法路由，拒绝而不是漏给静态面 SPA fallback。
      if (rawName.includes("/")) {
        sendError(res, 400, namedError("PluginFileShapeError", "删除路由只接受单个插件名"));
        return true;
      }
      const name = decodeSegment(rawName);
      if (name === undefined || name === "") {
        sendError(res, 403, namedError("PathEscapeError", "畸形百分号编码或空插件名"));
        return true;
      }
      return guard(res, async () => {
        const result = await pluginWorkspace.removePlugin(name);
        sendJson(res, 200, result);
      });
    }

    // —— client 构件：GET /api/plugin-artifacts/<name>/client（iframe 专用）——
    if (pathname.startsWith("/api/plugin-artifacts/")) {
      if (req.method !== "GET") {
        sendError(res, 405, new Error("仅支持 GET"));
        return true;
      }
      // 偏差 3（规格 §4.2 双围栏的显式豁免）：sandbox iframe 导航带 Origin: null，
      // 接受 缺省/"null"/白名单 三态，其余非法 Origin 仍 403。
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== "null" && !isAllowedOrigin(origin, port)) {
        sendError(res, 403, new Error("Origin 不在 loopback 白名单内"));
        return true;
      }
      const match = /^\/api\/plugin-artifacts\/([^/]+)\/client$/.exec(pathname);
      if (!match) {
        sendError(res, 404, namedError("PluginNotFoundError", "构件路由形状非法"));
        return true;
      }
      const name = decodeSegment(match[1]);
      if (name === undefined) {
        sendError(res, 403, namedError("PathEscapeError", "畸形百分号编码"));
        return true;
      }
      return guard(res, async () => {
        const artifact = await pluginWorkspace.getClientArtifact(name);
        if (!artifact) {
          // 无 client 半（host-only/从未构建/已卸载）：404，iframe 据此不挂载。
          throw namedError("PluginNotFoundError", `插件 "${name}" 没有可取的 client 构件`);
        }
        // 整读再包外壳：插件 bundle 是本地小产物（React 整包也就百 KB 量级），
        // loopback 场景内存代价可忽略；流式内联无法在尾部补 HTML 闭合标签。
        const bundle = await readFile(artifact.absolutePath, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": artifactCsp(port),
          "Cache-Control": "no-store",
        });
        res.end(renderArtifactShell(name, bundle));
      });
    }

    return false;
  };
}
