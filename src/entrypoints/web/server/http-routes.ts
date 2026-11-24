/**
 * HTTP 路由（β2 指令面/静态面 + β3 插件文件面分派）。
 *
 * 协议适配纪律（spec §6.1）：本文件不持有业务状态、不做事件变形，只做三件事——
 * loopback 围栏校验、指令 JSON 的白名单形状校验、把合法指令原样交给 carrier.send。
 * 查询类指令的回程不走 HTTP body：它们的应答本来就是投影事件，统一从 WS 回来，
 * HTTP 只回答 202"收到没有"，保持指令/事件双通道模型不被打洞。
 *
 * 状态码（spec §6.2）：202 已投递 / 400 JSON 或形状错误 / 403 围栏拒绝 /
 * 409 turn 互斥（RuntimeBusyError 的 .name 映射，不引 contract 内部模块）/ 500 其余异常。
 *
 * β3 起围栏/响应/body 读取的共享实现全部住在 http-util.ts，本文件只 re-export
 * 围栏两份纯函数——ws-hub 与既有测试从本路径导入的形状保持不变，围栏实现只此一份。
 */
import type { IncomingMessage, ServerResponse, Server as HttpServer } from "node:http";
import type {
  Carrier,
  RuntimeCommand,
  V2BodyLibrary,
  V2PluginWorkspace,
} from "../../../v2/runtime/index.js";
import {
  isAllowedHost,
  isAllowedOrigin,
  readLimitedBody,
  sendError,
  sendJson,
  type BodyErrorFactory,
} from "./http-util.js";
import { createPluginFilesRouter } from "./plugin-files-routes.js";
import { createBodyRouter } from "./body-routes.js";
import { createStaticServer, type StaticServer } from "./static.js";

// ws-hub 与 http-routes 测试经本路径取围栏函数：re-export 保导入面稳定，实现单一来源。
export { isAllowedHost, isAllowedOrigin };

/** 指令通道请求体上限 1MB：指令都是小 JSON，超限直接 400，防内存被大 body 撑爆。 */
const MAX_BODY_BYTES = 1024 * 1024;

/** 形状校验失败：路由层专用错误，映射 400；消息直接回给调用方（只含字段名，不含堆栈）。 */
class CommandShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandShapeError";
  }
}

/** 指令通道自己的 body 错误工厂：三态全部归 CommandShapeError，维持 β2 的 400 语义。 */
const COMMAND_BODY_ERRORS: BodyErrorFactory = {
  // 超限文案被 β2 http-routes 测试钉死为 "1MB"（指令通道的历史措辞），
  // 不吃通用实现的字节数消息；改名必须同步测试。
  limitExceeded: () => new CommandShapeError("请求体超过 1MB 上限"),
  empty: (message) => new CommandShapeError(message),
  invalidJson: (message) => new CommandShapeError(message),
};

/** 判别联合白名单：kind → 必备字段与类型；value 字段允许任意 JSON 值故不列入。 */
const COMMAND_SHAPES: Record<string, Record<string, "string" | "number">> = {
  sendUserMessage: { text: "string" },
  abortTurn: {},
  respondPermission: { requestId: "string", response: "string" },
  pluginsList: { requestId: "string" },
  pluginsReload: { name: "string" },
  // —— β3 生命周期四条：与 runtime/index.ts 的 dispatch case 同提交，switch 无 default ——
  pluginsMount: { name: "string" },
  pluginsUnmount: { name: "string" },
  pluginsBuild: { requestId: "string", name: "string" },
  // —— β4.0 清单登记两条：与 runtime dispatch case 同提交 ——
  pluginsJoin: { name: "string" },
  pluginsLeave: { name: "string" },
  // —— β4 装配工作台素材查询 ——
  materialsQuery: { requestId: "string" },
  // 三段数组不做形状层校验：saveAssembly 内的 parser 是权威，坏形状映 ManifestValidationError。
  assemblySave: {},
  assemblyTemplateList: { requestId: "string" },
  assemblyTemplateApply: { template: "string" },
  configNamespaces: { requestId: "string" },
  configGet: { requestId: "string", namespace: "string" },
  configSet: { namespace: "string", key: "string" },
  debugQuery: { requestId: "string", query: "string" },
  eventsReplay: { requestId: "string", afterSeq: "number" },
};

/** 枚举型字段的合法值白名单（字符串字段之外的第二层校验）。 */
const ENUM_FIELDS: Record<string, Record<string, readonly string[]>> = {
  respondPermission: {
    response: ["allow-always", "allow-once", "deny"],
  },
  debugQuery: {
    query: ["assembly", "turnState", "timeline", "messages"],
  },
};

/**
 * 白名单校验：不让任意 JSON 进 dispatcher。手写而非引校验库——指令联合只有 19 个成员，
 * 表驱动已覆盖；通过窄化为 RuntimeCommand（非法路径全部抛错，不会有逃逸的 any 进 carrier）。
 */
export function validateCommand(raw: unknown): RuntimeCommand {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new CommandShapeError("请求体必须是 JSON 对象");
  }
  const candidate = raw as Record<string, unknown>;
  const kind = candidate.kind;
  if (typeof kind !== "string" || !(kind in COMMAND_SHAPES)) {
    throw new CommandShapeError(`未知指令 kind：${String(kind)}`);
  }
  const shape = COMMAND_SHAPES[kind];
  for (const [field, expectedType] of Object.entries(shape)) {
    const value = candidate[field];
    if (typeof value !== expectedType) {
      throw new CommandShapeError(`指令 ${kind} 字段 ${field} 必须是 ${expectedType}`);
    }
  }
  // 枚举字段第二层：response/query 的取值必须在冻结名单内。
  for (const [field, allowed] of Object.entries(ENUM_FIELDS[kind] ?? {})) {
    if (!allowed.includes(candidate[field] as string)) {
      throw new CommandShapeError(`指令 ${kind} 字段 ${field} 取值非法：${String(candidate[field])}`);
    }
  }
  // debugQuery 的 turnId 是可选字段，出现时必须是字符串。
  if (kind === "debugQuery" && candidate.turnId !== undefined && typeof candidate.turnId !== "string") {
    throw new CommandShapeError("指令 debugQuery 字段 turnId 必须是字符串");
  }
  return raw as RuntimeCommand;
}

export interface WebRoutesDeps {
  /** 指令投递目标（生产为 runtime 自带的 InProcessCarrier）。 */
  carrier: Carrier;
  /** 实际监听端口（--port 0 时是系统分配后的端口），Host 白名单按它构造。 */
  port: number;
  /** 静态面（可注入测试替身）。 */
  staticServer?: StaticServer;
  /**
   * β3 插件文件面门面。生产组装（server/index.ts）必传；指令通道分层单测不传，
   * 此时插件七路由不挂载——与 staticServer 的可选注入同构，缺件不影响指令/静态面。
   */
  pluginWorkspace?: V2PluginWorkspace;
  /**
   * v2.1-L1 人体库门面。生产组装（server/index.ts）必传；指令通道分层单测不传，
   * 此时 /api/bodies 不挂载——与 pluginWorkspace 的可选注入同构。
   */
  bodyLibrary?: V2BodyLibrary;
}

/** 构造 node:http 请求监听器；WS 升级在 ws-hub 经 server 的 upgrade 事件单独接管。 */
export function createRequestListener(deps: WebRoutesDeps) {
  const staticServer = deps.staticServer ?? createStaticServer();
  // 文件面路由是独立 if 链：传入 workspace 才构造，返回 false 时落回本文件的指令/静态分派。
  const pluginFilesRoute = deps.pluginWorkspace
    ? createPluginFilesRouter({ port: deps.port, pluginWorkspace: deps.pluginWorkspace })
    : undefined;
  // v2.1-L1 人体库路由，同样可选注入。
  const bodyRoute = deps.bodyLibrary
    ? createBodyRouter({ port: deps.port, bodyLibrary: deps.bodyLibrary })
    : undefined;

  return async function listener(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // —— 第一道围栏：所有 HTTP 流量先过 Host 白名单 ——
    if (!isAllowedHost(req.headers.host, deps.port)) {
      sendError(res, 403, new Error("Host 不在 loopback 白名单内"));
      return;
    }

    const url = new URL(req.url ?? "/", `http://127.0.0.1:${deps.port}`);

    // —— 健康检查：不触达内核，供进程守护/符合性测试探活 ——
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    // —— β3 插件文件面七路由：命中即全权响应，未命中返回 false 落回下方分派 ——
    if (pluginFilesRoute && (await pluginFilesRoute(req, res, url))) {
      return;
    }

    // —— v2.1-L1 人体库路由：命中即全权响应，未命中继续落回指令/静态分派 ——
    if (bodyRoute && (await bodyRoute(req, res, url))) {
      return;
    }

    // —— 指令通道：仅此一条 POST 路由 ——
    if (url.pathname === "/api/commands") {
      if (req.method !== "POST") {
        sendError(res, 405, new Error("仅支持 POST"));
        return;
      }
      try {
        const body = await readLimitedBody(req, MAX_BODY_BYTES, COMMAND_BODY_ERRORS);
        const command = validateCommand(body);
        // 投递成功即 202：turn 是异步生命周期，结果经投影事件从 WS 下行，不等 turn 跑完。
        await deps.carrier.send(command);
        res.writeHead(202, { "Cache-Control": "no-store" });
        res.end();
      } catch (error) {
        if (error instanceof CommandShapeError) {
          sendError(res, 400, error);
          return;
        }
        // 按 .name 映射而非 instanceof：server 半只依赖 runtime barrel，
        // 不 import contract/errors 内部模块（边界规则五 a）。
        if (error instanceof Error && error.name === "RuntimeBusyError") {
          sendError(res, 409, error);
          return;
        }
        sendError(res, 500, error);
      }
      return;
    }

    // —— WS 路径不会走到这里：upgrade 事件在 HTTP 路由之前接管 ——
    if (url.pathname === "/api/events") {
      sendError(res, 426, new Error("请使用 WebSocket 升级连接 /api/events"));
      return;
    }

    // —— 静态面：GET 托管 client/dist，其余方法一律 405 ——
    if (req.method !== "GET") {
      sendError(res, 405, new Error("静态资源仅支持 GET"));
      return;
    }
    const resolution = staticServer.resolve(url.pathname);
    switch (resolution.kind) {
      case "forbidden":
        sendError(res, 404, new Error("资源不存在"));
        return;
      case "notBuilt":
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(resolution.html);
        return;
      case "file":
      case "fallback": {
        // 静态文件同步读取：Vite 产物都是小文件，且 loopback 单用户场景没有并发压力。
        const { createReadStream } = await import("node:fs");
        res.writeHead(200, { "Content-Type": resolution.mime });
        createReadStream(resolution.absolutePath).pipe(res);
        return;
      }
    }
  };
}

/** 类型锚点：确保工厂接收的 server 形态与 ws-hub 挂载点一致（仅编译期作用）。 */
export type { HttpServer };
