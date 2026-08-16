/**
 * 根据 server 配置构造具体 Transport（stdio / streamable HTTP）。
 *
 * 抽成一个小工厂，让 registry 不直接 import 两个 transport 具体类之外还能在测试里替换。
 * OAuth 的 Bearer 令牌（Step 15）由 registry 解析后以 Authorization 头形式注入；它优先于
 * server.headers 里可能配置的同名头（运行时获取的令牌才是权威凭据）。
 */
import type { ResolvedMcpServerConfig } from "../../config/types.js";
import { HttpTransport } from "./http.js";
import { StdioTransport } from "./stdio.js";
import type { Transport } from "./types.js";

export function createTransport(
  server: ResolvedMcpServerConfig,
  workspaceRoot: string,
  /** 连接期固定的附加头（OAuth Bearer 等）；仅 HTTP 生效。 */
  extraHeaders?: Record<string, string>,
): Transport {
  if (server.transport === "stdio") {
    return new StdioTransport({
      command: server.command,
      args: server.args,
      env: server.env,
      // server 配置里的 cwd 已在 loader 归约为 workspaceRoot（缺省）；显式配置也允许，
      // 但 workspace 边界由 file 工具层保证（MCP 子进程本身不受 workspace 限制——它是外部程序）。
      cwd: server.cwd ?? workspaceRoot,
    });
  }
  return new HttpTransport({
    url: server.url,
    headers: {
      ...(server.headers ?? {}),
      ...(extraHeaders ?? {}),
    },
  });
}
