/**
 * OAuth 2.0 Authorization Server Metadata（RFC 8414）发现。
 *
 * 给定一个 MCP HTTP server URL，按 MCP 规范探测其授权服务器元数据：
 *   1. `<origin>/.well-known/oauth-authorization-server`
 *   2. 若 404，再试 `<origin>/.well-known/oauth-authorization-server<pathname>`
 * 也允许配置显式的 metadata URL（server.oauth.authServerMetadataUrl），跳过探测。
 *
 * 发现结果在进程内按 URL 缓存：metadata 在一次授权流程期间不变，没必要重复请求。
 */
import { McpError } from "../errors.js";

/** RFC 8414 中我们实际用到的字段（其余字段忽略，不强制校验）。 */
export type AuthorizationServerMetadata = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** RFC 7591 动态客户端注册端点；缺失表示该 AS 不支持动态注册。 */
  registrationEndpoint?: string;
  /** AS 支持的 scope；仅用于参考，不强制。 */
  scopesSupported?: string[];
};

const metadataCache = new Map<string, AuthorizationServerMetadata>();

/**
 * 发现（或读取缓存的）授权服务器元数据。
 *
 * @param serverUrl MCP HTTP server 的 endpoint（如 https://api.example.com/mcp）。
 * @param explicitMetadataUrl 配置里显式给定的 metadata URL；给定则直接请求它。
 */
export async function discoverAuthorizationServer(
  serverUrl: string,
  explicitMetadataUrl?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AuthorizationServerMetadata> {
  const candidates = explicitMetadataUrl
    ? [explicitMetadataUrl]
    : buildMetadataCandidates(serverUrl);

  for (const url of candidates) {
    if (metadataCache.has(url)) return metadataCache.get(url)!;
    const metadata = await tryFetchMetadata(url, fetchImpl);
    if (metadata) {
      metadataCache.set(url, metadata);
      return metadata;
    }
  }

  throw new McpError(
    `Could not discover OAuth authorization server metadata for ${serverUrl}. ` +
      "Set `oauth.authServerMetadataUrl` explicitly in the server config.",
    "auth",
  );
}

/** 按 RFC 8414 / MCP 约定构造候选 metadata URL 列表。 */
function buildMetadataCandidates(serverUrl: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new McpError(`Invalid MCP server URL: ${serverUrl}`, "auth");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new McpError(`MCP server URL must be http(s): ${serverUrl}`, "auth");
  }

  const origin = `${parsed.protocol}//${parsed.host}`;
  const wellKnown = `${origin}/.well-known/oauth-authorization-server`;
  // RFC 8414：受保护资源有路径前缀时，把 pathname 追加到 well-known 之后。
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path && path !== "/") {
    return [wellKnown, `${wellKnown}${path}`];
  }
  return [wellKnown];
}

async function tryFetchMetadata(
  url: string,
  fetchImpl: typeof fetch,
): Promise<AuthorizationServerMetadata | null> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    // 网络错误：没有缓存就直接抛（与 404 区分——404 表示该路径无 metadata，
    // 网络错误意味着连 AS 都到不了，继续试下一个候选也没意义）。
    throw new McpError(
      `Failed to fetch OAuth metadata from ${url}: ${err instanceof Error ? err.message : String(err)}`,
      "auth",
      err,
    );
  }

  if (response.status === 404) return null;
  if (!response.ok) {
    throw new McpError(
      `OAuth metadata request to ${url} returned ${response.status}.`,
      "auth",
    );
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch (err) {
    throw new McpError(`OAuth metadata at ${url} is not valid JSON.`, "auth", err);
  }
  return parseMetadata(raw, url);
}

function parseMetadata(raw: unknown, url: string): AuthorizationServerMetadata {
  if (!raw || typeof raw !== "object") {
    throw new McpError(`OAuth metadata at ${url} must be a JSON object.`, "auth");
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.issuer !== "string" || typeof r.authorization_endpoint !== "string" ||
      typeof r.token_endpoint !== "string") {
    throw new McpError(
      `OAuth metadata at ${url} is missing required fields (issuer/authorization_endpoint/token_endpoint).`,
      "auth",
    );
  }
  return {
    issuer: r.issuer,
    authorizationEndpoint: r.authorization_endpoint,
    tokenEndpoint: r.token_endpoint,
    ...(typeof r.registration_endpoint === "string"
      ? { registrationEndpoint: r.registration_endpoint }
      : {}),
    ...(Array.isArray(r.scopes_supported)
      ? { scopesSupported: r.scopes_supported.filter((s): s is string => typeof s === "string") }
      : {}),
  };
}
