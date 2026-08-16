/**
 * OAuth 2.0 Dynamic Client Registration（RFC 7591）。
 *
 * 当 server 没有预配置 client_id、且 AS metadata 暴露了 registration_endpoint 时，
 * 我们现场注册一个本机公开客户端（PKCE 保护，无 client_secret），拿到 client_id。
 *
 * 注册结果在进程内按 registrationEndpoint 缓存：client_id 长期有效，没必要每次授权都重注。
 * 不持久化 client_id（注册成本低，且避免在 auth.json 之外再落盘客户端身份）。
 */
import { McpError } from "../errors.js";
import type { AuthorizationServerMetadata } from "./metadata.js";

export type RegisteredClient = {
  clientId: string;
  clientSecret?: string;
};

const clientCache = new Map<string, RegisteredClient>();

/**
 * 动态注册客户端；已有缓存则直接返回。
 *
 * @param redirectUri 本机回调 URI，作为 redirect_uris 登记。
 */
export async function registerClient(
  metadata: AuthorizationServerMetadata,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RegisteredClient> {
  if (!metadata.registrationEndpoint) {
    throw new McpError(
      "Authorization server does not expose a registration_endpoint and no static clientId is configured.",
      "auth",
    );
  }

  const cacheKey = metadata.registrationEndpoint;
  const cached = clientCache.get(cacheKey);
  if (cached) return cached;

  const body = {
    client_name: "Warpcode (MCP client)",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    // 本机公开客户端：用 PKCE 保护，不持有 secret。
    token_endpoint_auth_method: "none",
    scope: "openid profile email",
  };

  let response: Response;
  try {
    response = await fetchImpl(metadata.registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new McpError(
      `Dynamic client registration failed: ${err instanceof Error ? err.message : String(err)}`,
      "auth",
      err,
    );
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new McpError(
      `Dynamic client registration returned ${response.status}: ${text.slice(0, 300)}`,
      "auth",
    );
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch (err) {
    throw new McpError("Dynamic client registration returned invalid JSON.", "auth", err);
  }
  if (!raw || typeof raw !== "object" || typeof (raw as Record<string, unknown>).client_id !== "string") {
    throw new McpError("Dynamic client registration response is missing client_id.", "auth");
  }
  const r = raw as Record<string, unknown>;
  const client: RegisteredClient = {
    clientId: r.client_id as string,
    ...(typeof r.client_secret === "string" ? { clientSecret: r.client_secret } : {}),
  };
  clientCache.set(cacheKey, client);
  return client;
}
