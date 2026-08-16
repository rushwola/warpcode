/**
 * OAuth 令牌存取的薄封装。
 *
 * 底层走 auth.json（0600）的 getOAuthCredential/setOAuthCredential，与 api_key 同一安全边界。
 * 这里只负责按 server 维度派生稳定的 credential id（`oauth:<serverId>`），并把 token endpoint
 * 返回的秒级 expires_in 换算成绝对 expiresAt。
 */
import { getOAuthCredential, setOAuthCredential, unsetCredential, type OAuthCredential } from "../../config/auth/store.js";

/** 派生某个 MCP server 在 auth.json 里的 OAuth 凭证 id。 */
export function oauthCredentialId(serverId: string): string {
  return `oauth:${serverId}`;
}

export function loadOAuthToken(serverId: string, serverUrl: string): OAuthCredential | undefined {
  const cred = getOAuthCredential(oauthCredentialId(serverId));
  // 防御：serverUrl 变了（换了部署）旧 token 不应再用。
  if (cred && cred.serverUrl !== serverUrl) return undefined;
  return cred;
}

/** 保存（或更新）token；tokenEndpoint 返回 expires_in 秒时换算为绝对过期时间。 */
export function saveOAuthToken(
  serverId: string,
  serverUrl: string,
  token: {
    accessToken: string;
    refreshToken?: string;
    expiresIn?: number;
    clientId?: string;
  },
): void {
  const credential: OAuthCredential = {
    type: "oauth",
    accessToken: token.accessToken,
    serverUrl,
    ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
    ...(token.clientId ? { clientId: token.clientId } : {}),
    ...(typeof token.expiresIn === "number" && Number.isFinite(token.expiresIn)
      ? { expiresAt: new Date(Date.now() + token.expiresIn * 1000).toISOString() }
      : {}),
  };
  setOAuthCredential(oauthCredentialId(serverId), credential);
}

/** 清除某个 server 的 OAuth 凭证（刷新彻底失败、用户登出时）。 */
export function clearOAuthToken(serverId: string): void {
  // unsetCredential 对 api_key/oauth 一视同仁，幂等。
  unsetCredential(oauthCredentialId(serverId));
}

/** 判断 access token 是否已过期或在 60s 内过期（提前刷新窗口）。 */
export function isExpiredOrExpiring(cred: OAuthCredential, withinMs = 60_000): boolean {
  if (!cred.expiresAt) return false; // 无过期时间 → 视为长期有效
  const expires = Date.parse(cred.expiresAt);
  if (Number.isNaN(expires)) return false;
  return Date.now() >= expires - withinMs;
}
