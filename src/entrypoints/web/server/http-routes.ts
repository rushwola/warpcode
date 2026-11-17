/**
 * HTTP 路由（β2 web server 的指令面与静态面分派）。
 *
 * 协议适配纪律（spec §6.1）：本文件不持有业务状态、不做事件变形，只做三件事——
 * loopback 围栏校验、指令 JSON 的白名单形状校验、把合法指令原样交给 carrier.send。
 * 查询类指令的回程不走 HTTP body：它们的应答本来就是投影事件，统一从 WS 回来，
 * HTTP 只回答 202"收到没有"，保持指令/事件双通道模型不被打洞。
 *
 * 状态码（spec §6.2）：202 已投递 / 400 JSON 或形状错误 / 403 围栏拒绝 /
 * 409 turn 互斥（RuntimeBusyError 的 .name 映射，不引 contract 内部模块）/ 500 其余异常。
 */
import type { IncomingMessage, ServerResponse, Server as HttpServer } from "node:http";
import type { Carrier, RuntimeCommand } from "../../../v2/runtime/index.js";
import { createStaticServer, type StaticServer } from "./static.js";

/** 请求体上限 1MB：指令都是小 JSON，超限直接 400，防内存被大 body 撑爆。 */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Host 头白名单（spec §6.5）：只放行 loopback 三形态，挡 DNS rebinding——
 * 恶意域名把解析指到 127.0.0.1 后，浏览器携带的 Host 会是恶意域名而非白名单成员。
 * 导出给 ws-hub 复用同一套判定，围栏只允许有这一份实现。
 */
export function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  // Host 大小写不敏感；去掉浏览器可能附带的空白，不做"缺省端口"宽松匹配——
  // 本服务只监听非标准端口，浏览器总会带上端口，宽松只会扩大攻击面。
  const host = hostHeader.trim().toLowerCase();
  return (
    host === `127.0.0.1:${port}` ||
    host === `localhost:${port}` ||
    host === `[::1]:${port}`
  );
}

/**
 * Origin 围栏：浏览器 WS 升级/fetch 必带 Origin，其 host 段必须命中同一白名单；
 * 非浏览器客户端（Node 测试、curl）没有 Origin，放行但留给调用方记 debug 日志。
 */
export function isAllowedOrigin(originHeader: string | undefined, port: number): boolean {
  if (!originHeader) return true;
  try {
    const url = new URL(originHeader);
    return isAllowedHost(url.host, port);
  } catch {
    return false;
  }
}

/** 形状校验失败：路由层专用错误，映射 400；消息直接回给调用方（只含字段名，不含堆栈）。 */
class CommandShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandShapeError";
  }
}

/** 判别联合白名单：kind → 必备字段与类型；value 字段允许任意 JSON 值故不列入。 */
const COMMAND_SHAPES: Record<string, Record<string, "string" | "number">> = {
  sendUserMessage: { text: "string" },
  abortTurn: {},
  respondPermission: { requestId: "string", response: "string" },
  pluginsList: { requestId: "string" },
  pluginsReload: { name: "string" },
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
 * 白名单校验：不让任意 JSON 进 dispatcher。手写而非引校验库——指令联合只有 9 个成员，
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    // loopback 也不带凭证语义：显式禁缓存，防浏览器/中间代理缓存指令应答。
    "Cache-Control": "no-store",
  });
  res.end(json);
}

function sendError(res: ServerResponse, status: number, error: unknown): void {
  // 错误体统一 {error:{name,message}}：Error 在 HTTP 边界归一化，堆栈不离开进程。
  const name = error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, status, { error: { name, message } });
}

export interface WebRoutesDeps {
  /** 指令投递目标（生产为 runtime 自带的 InProcessCarrier）。 */
  carrier: Carrier;
  /** 实际监听端口（--port 0 时是系统分配后的端口），Host 白名单按它构造。 */
  port: number;
  /** 静态面（可注入测试替身）。 */
  staticServer?: StaticServer;
}

/** 构造 node:http 请求监听器；WS 升级在 ws-hub 经 server 的 upgrade 事件单独接管。 */
export function createRequestListener(deps: WebRoutesDeps) {
  const staticServer = deps.staticServer ?? createStaticServer();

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

    // —— 指令通道：仅此一条 POST 路由 ——
    if (url.pathname === "/api/commands") {
      if (req.method !== "POST") {
        sendError(res, 405, new Error("仅支持 POST"));
        return;
      }
      try {
        const body = await readLimitedBody(req);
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

/** 有界读取请求体：超 1MB 直接抛错，由上层映射 400。 */
function readLimitedBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new CommandShapeError("请求体超过 1MB 上限"));
        // pause 而非 destroy：停掉后续 data（TCP 背压由内核接管，内存不继续涨），
        // 同时保留响应通道让上层把干净的 400 发出去；destroy 会让客户端只见连接重置。
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.length === 0) {
        reject(new CommandShapeError("请求体为空"));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new CommandShapeError("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

/** 类型锚点：确保工厂接收的 server 形态与 ws-hub 挂载点一致（仅编译期作用）。 */
export type { HttpServer };
