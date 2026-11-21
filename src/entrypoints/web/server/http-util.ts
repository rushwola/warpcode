/**
 * HTTP 共享部件（β3 从 http-routes 抽出）：围栏纯函数、JSON 响应、有界 body 读取
 * 与插件文件面的错误名 → 状态码映射。
 *
 * 抽文件的动机：β3 的 plugin-files-routes 与既有指令通道需要同一套 loopback 围栏
 * 与错误体形状，复制两份必然漂移。本文件不持有业务状态，全部是无状态纯函数/小工具。
 * 边界规则五 a：本模块只许依赖 node 内置与 server 包内同级模块。
 */
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Host 头白名单（spec §6.5）：只放行 loopback 三形态，挡 DNS rebinding——
 * 恶意域名把解析指到 127.0.0.1 后，浏览器携带的 Host 会是恶意域名而非白名单成员。
 * ws-hub 经 http-routes 的再导出复用同一判定，围栏只允许有这一份实现。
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

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    // loopback 也不带凭证语义：显式禁缓存，防浏览器/中间代理缓存指令应答。
    "Cache-Control": "no-store",
  });
  res.end(json);
}

export function sendError(res: ServerResponse, status: number, error: unknown): void {
  // 错误体统一 {error:{name,message}}：Error 在 HTTP 边界归一化，堆栈不离开进程。
  const name = error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, status, { error: { name, message } });
}

/**
 * body 读取错误工厂：两条通道（指令 / 插件文件）各自决定错误名，
 * 状态码映射因此能继续按 error.name 表驱动，不在读取层硬编码 HTTP 语义。
 */
export interface BodyErrorFactory {
  limitExceeded(message: string): Error;
  empty(message: string): Error;
  invalidJson(message: string): Error;
}

/**
 * 有界读取请求体并解析 JSON。超限立刻 pause（TCP 背压停后续 data，内存不继续涨），
 * 保留响应通道让上层发干净的 4xx；destroy 会让客户端只见连接重置。
 */
export function readLimitedBody(
  req: IncomingMessage,
  limitBytes: number,
  errors: BodyErrorFactory,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(errors.limitExceeded(`请求体超过 ${limitBytes} 字节上限`));
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.length === 0) {
        reject(errors.empty("请求体为空"));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(errors.invalidJson("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * 插件文件面错误名 → HTTP 状态码（spec §4.2 路由表）。
 * 按 .name 字符串匹配而非 instanceof：server 半受边界规则五 a 限制看不见
 * loader 内部模块，脏腑在抛出点已经把错误名归一到这张表。
 */
const WORKSPACE_ERROR_STATUS: Record<string, number> = {
  // 形状类：坏清单、非法名字/模板、删受保护文件。
  PluginFileShapeError: 400,
  // β4 接线跨引用错误（导出缺失、穴道非法等），画布据此定位节点。
  BindingTargetError: 400,
  // v2.1-L1 人体引用解析/校验失败、人体库存取错误：用户配置问题（引用缺失、人体违反拓扑
  // 不变量），按 400 回给客户端，错误消息已带 JSON path，不能当 500 伪装成服务端故障。
  BodyReferenceError: 400,
  BodyStoreError: 400,
  // 穿越类：路径逃出插件目录、symlink、扩展名白名单外。
  PathEscapeError: 403,
  // 插件或文件不存在。
  PluginNotFoundError: 404,
  // 状态冲突：同名已存在 / 挂载态删除 / 未登记就 mount（β4.0）。
  PluginExistsError: 409,
  PluginStateError: 409,
  PluginNotListedError: 409,
  // 文件面独立的 1 MiB 上限（与指令通道 1MB 是两个常量）。
  PluginPayloadTooLargeError: 413,
};

/** 映射文件面错误；未登记的名字按 500 兜底，不让未知错误伪装成客户端问题。 */
export function mapWorkspaceError(error: unknown): number {
  if (error instanceof Error) {
    const mapped = WORKSPACE_ERROR_STATUS[error.name];
    if (mapped !== undefined) return mapped;
  }
  return 500;
}
