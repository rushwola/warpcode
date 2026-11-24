/**
 * 人体库 REST 路由（v2.1-L1）：web 人体库页与 .warpbody 导入导出的 HTTP 面。
 *
 * 路由表（与 /api/plugin-files 并列，Vite 单一 /api 代理覆盖）：
 *   GET    /api/bodies                          全局人体列表
 *   GET    /api/bodies/current                  当前工作区绑定引用
 *   POST   /api/bodies/from-template            从内置模板新建（JSON body）
 *   POST   /api/bodies/bind                     绑定人体到当前工作区（JSON body）
 *   POST   /api/bodies/import                   上传 .warpbody（application/zip 原始字节）
 *   GET    /api/bodies/<ref>/manifest           读人体清单
 *   GET    /api/bodies/<ref>/readiness          凭证就绪检查
 *   GET    /api/bodies/<ref>/export             下载 .warpbody
 *
 * 与 plugin-files-routes 同纪律：本层只做 HTTP 形状/围栏/body 上限，逻辑全在 bodyLibrary 脏腑；
 * 错误按 name 映状态码，错误体不含堆栈与磁盘绝对路径。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { V2BodyLibrary } from "../../../v2/runtime/index.js";
import {
  isAllowedOrigin,
  readLimitedBody,
  sendError,
  sendJson,
  type BodyErrorFactory,
} from "./http-util.js";

/** 上传上限与 zip 层的 maxArchiveBytes 对齐：超限在 HTTP 层就挡，不进解析器。 */
const IMPORT_LIMIT_BYTES = 16 * 1024 * 1024;

const BODY_ERROR_FACTORY: BodyErrorFactory = {
  limitExceeded: (message) => namedError("BodyPayloadTooLargeError", message),
  empty: (message) => namedError("BodyLibraryError", message),
  invalidJson: (message) => namedError("BodyLibraryError", message),
};

/** 人体库错误名 → HTTP 状态码；未登记的名字按 400（都是用户输入问题），未知才 500。 */
const BODY_ERROR_STATUS: Record<string, number> = {
  // 存储/库/包错误：用户可纠正的输入问题。
  BodyStoreError: 400,
  BodyLibraryError: 400,
  BodyPackageError: 400,
  ZipError: 400,
  BodyReferenceError: 400,
};

function mapBodyError(error: unknown): number {
  if (error instanceof Error) {
    const mapped = BODY_ERROR_STATUS[error.name];
    if (mapped !== undefined) {
      // not_found 语义给 404、already_exists 给 409——code 在错误类上，name 表保持小而稳。
      const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
      if (code === "not_found") return 404;
      if (code === "already_exists") return 409;
      return mapped;
    }
  }
  return 500;
}

function namedError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

export interface BodyRouterDeps {
  port: number;
  bodyLibrary: V2BodyLibrary;
}

/** 返回 true 表示请求归属本路由且已响应；false 交回后续分派。 */
export function createBodyRouter(deps: BodyRouterDeps) {
  const { bodyLibrary, port } = deps;

  function rejectIfBadOrigin(req: IncomingMessage, res: ServerResponse): boolean {
    if (isAllowedOrigin(req.headers.origin, port)) return false;
    sendError(res, 403, new Error("Origin 不在 loopback 白名单内"));
    return true;
  }

  async function guard(res: ServerResponse, action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      sendError(res, mapBodyError(error), error);
    }
  }

  return async function bodyRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (!url.pathname.startsWith("/api/bodies")) return false;
    if (rejectIfBadOrigin(req, res)) return true;
    const segments = url.pathname.split("/").filter(Boolean); // ["api","bodies", ...]

    // —— 集合级路由 ——
    if (segments.length === 2) {
      if (req.method === "GET") {
        await guard(res, async () => sendJson(res, 200, { bodies: await bodyLibrary.listBodies() }));
        return true;
      }
      sendError(res, 405, new Error("方法不允许"));
      return true;
    }

    const sub = segments[2];

    // GET /api/bodies/current
    if (sub === "current" && req.method === "GET") {
      await guard(res, async () =>
        sendJson(res, 200, { body: (await bodyLibrary.currentBinding()) ?? null }),
      );
      return true;
    }

    // POST /api/bodies/from-template
    if (sub === "from-template" && req.method === "POST") {
      await guard(res, async () => {
        const payload = (await readLimitedBody(req, 1024 * 1024, BODY_ERROR_FACTORY)) as {
          templateId?: unknown;
          name?: unknown;
          version?: unknown;
        };
        if (
          typeof payload.templateId !== "string" ||
          typeof payload.name !== "string" ||
          typeof payload.version !== "string"
        ) {
          throw namedError("BodyLibraryError", "需要字符串字段 templateId/name/version");
        }
        const stored = await bodyLibrary.createFromTemplate(payload.templateId, {
          name: payload.name,
          version: payload.version,
        });
        sendJson(res, 201, stored);
      });
      return true;
    }

    // POST /api/bodies/bind
    if (sub === "bind" && req.method === "POST") {
      await guard(res, async () => {
        const payload = (await readLimitedBody(req, 64 * 1024, BODY_ERROR_FACTORY)) as {
          ref?: unknown;
        };
        if (typeof payload.ref !== "string") {
          throw namedError("BodyLibraryError", "需要字符串字段 ref");
        }
        const result = await bodyLibrary.bindWorkspace(payload.ref);
        sendJson(res, 200, result);
      });
      return true;
    }

    // POST /api/bodies/import（原始 zip 字节，非 JSON）
    if (sub === "import" && req.method === "POST") {
      await guard(res, async () => {
        const archive = await readRawBody(req);
        const stored = await bodyLibrary.importArchive(archive);
        sendJson(res, 201, stored);
      });
      return true;
    }

    // —— 单体路由：/api/bodies/<ref>/<action>，ref 含 @ 但不含 / ——
    if (segments.length === 4) {
      const ref = decodeURIComponent(sub);
      const action = segments[3];
      if (action === "manifest" && req.method === "GET") {
        await guard(res, async () => sendJson(res, 200, await bodyLibrary.readBody(ref)));
        return true;
      }
      if (action === "readiness" && req.method === "GET") {
        await guard(res, async () => sendJson(res, 200, await bodyLibrary.readiness(ref)));
        return true;
      }
      if (action === "export" && req.method === "GET") {
        await guard(res, async () => {
          const archive = await bodyLibrary.exportArchive(ref);
          // 文件名用安全字符拼，Content-Disposition 不回显用户可控的任意路径。
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="${ref.replace(/[^a-z0-9@._-]/gi, "_")}.warpbody"`,
            "Cache-Control": "no-store",
          });
          res.end(archive);
        });
        return true;
      }
    }

    sendError(res, 404, new Error("未知人体库路由"));
    return true;
  };

  /** 原始字节读取（zip 不是 JSON，不能走 readLimitedBody 的 JSON 解析）。 */
  function readRawBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > IMPORT_LIMIT_BYTES) {
          reject(namedError("BodyPayloadTooLargeError", `人体包超过 ${IMPORT_LIMIT_BYTES} 字节上限`));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (chunks.length === 0) {
          reject(namedError("BodyLibraryError", "上传体为空"));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
      req.on("error", reject);
    });
  }
}
