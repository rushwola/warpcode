/**
 * OAuth 2.1 PKCE 授权流程编排（spec §9）。
 *
 * McpOAuthManager 负责：
 * - 对配置了 oauth 段的 HTTP server，在连接前取一个有效的 Bearer token；
 * - 没有 token 或 refresh 失败时，发起完整的 PKCE 浏览器授权（authorize → 本机回调
 *   → token exchange），把令牌存进 auth.json（0600）；
 * - access_token 临近过期（提前 60s）时用 refresh_token 静默续期；
 * - 把有效 token 以 Authorization 头形式提供给 HttpTransport。
 *
 * 它不关心 MCP 协议本身，只做 OAuth；registry 在握手遇到 401 时调它触发授权。
 */
import type { ResolvedMcpServerConfig } from "../../config/types.js";
import { McpError } from "../errors.js";
import { discoverAuthorizationServer, type AuthorizationServerMetadata } from "./metadata.js";
import { registerClient } from "./dynamic-reg.js";
import { generateCodeChallenge, generateCodeVerifier, generateState } from "./pkce.js";
import { LocalHttpCallbackReceiver } from "./local-http-receiver.js";
import { SystemBrowserOpener } from "./system-browser-opener.js";
import type { BrowserOpener, OAuthHostServices } from "./host-services.js";
import type { OAuthCallbackReceiver } from "./callback-receiver.js";
import {
  clearOAuthToken,
  isExpiredOrExpiring,
  loadOAuthToken,
  saveOAuthToken,
} from "./token-store.js";

type TokenResponse = {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
};

export type AuthorizeResult = {
  /** 完成授权后的访问令牌（Bearer）。 */
  accessToken: string;
  /** 生成的授权 URL（供 UI 展示/手动复制，浏览器打开失败时有用）。 */
  authUrl: string;
};

export class McpOAuthManager {
  private readonly receiver: OAuthCallbackReceiver;
  private readonly browser: BrowserOpener;
  /** 正在进行的授权流程（按 serverId 去重，避免并发触发两次浏览器授权）。 */
  private readonly inFlight = new Map<string, Promise<AuthorizeResult>>();

  constructor(hostServices: OAuthHostServices = {}) {
    this.receiver = hostServices.oauthReceiver ?? new LocalHttpCallbackReceiver();
    this.browser = hostServices.browserOpener ?? new SystemBrowserOpener();
  }

  /**
   * 返回当前可用的 Authorization 头值（"Bearer <token>"）。
   * 没有有效令牌且无法静默刷新时返回 null（调用方应转 needs-auth / 触发 authorize）。
   */
  async getAuthHeader(server: ResolvedMcpServerConfig): Promise<string | null> {
    if (server.transport !== "http" || !server.oauth) return null;

    const stored = loadOAuthToken(server.id, server.url);
    if (!stored) return null;

    if (isExpiredOrExpiring(stored)) {
      if (stored.refreshToken) {
        try {
          const metadata = await discoverAuthorizationServer(server.url, server.oauth.authServerMetadataUrl);
          const refreshed = await this.exchangeRefreshToken(metadata, stored.refreshToken, stored.clientId);
          saveOAuthToken(server.id, server.url, { ...refreshed, clientId: stored.clientId });
          return `Bearer ${refreshed.accessToken}`;
        } catch (err) {
          // refresh 失效：清掉旧令牌，回退到 needs-auth（下次 authorize 重新走浏览器）。
          clearOAuthToken(server.id);
          throw new McpError(
            `OAuth token refresh failed: ${err instanceof Error ? err.message : String(err)}`,
            "auth",
            err,
          );
        }
      }
      // 没有 refresh_token 且已过期：必须重新授权。
      return null;
    }
    return `Bearer ${stored.accessToken}`;
  }

  /**
   * 发起完整 PKCE 授权流程（浏览器 → 本机回调 → 换 token）。
   * 并发调用同一 server 时复用同一个 in-flight Promise。
   */
  async authorize(server: ResolvedMcpServerConfig, signal?: AbortSignal): Promise<AuthorizeResult> {
    if (server.transport !== "http" || !server.oauth) {
      throw new McpError(`Server "${server.id}" does not use OAuth.`, "auth");
    }
    const existing = this.inFlight.get(server.id);
    if (existing) return existing;

    const promise = this.runAuthorize(server, signal).finally(() => {
      this.inFlight.delete(server.id);
    });
    this.inFlight.set(server.id, promise);
    return promise;
  }

  private async runAuthorize(
    server: ResolvedMcpServerConfig & { transport: "http" },
    signal?: AbortSignal,
  ): Promise<AuthorizeResult> {
    const oauth = server.oauth!;
    const metadata = await discoverAuthorizationServer(server.url, oauth.authServerMetadataUrl);

    // client_id：配置优先，否则动态注册（RFC 7591）。
    let clientId = oauth.clientId;
    if (!clientId) {
      // 先起回调拿 redirect_uri，动态注册需要登记它。
      const state = generateState();
      const listener = await this.receiver.start(state);
      try {
        const registered = await registerClient(metadata, listener.redirectUri);
        clientId = registered.clientId;
        return await this.completeAuthorization(server, metadata, clientId, listener, state, signal);
      } finally {
        await listener.close();
      }
    }

    // 静态 client_id：标准流程，起回调、拼 URL、开浏览器。
    const state = generateState();
    const listener = await this.receiver.start(state);
    try {
      return await this.completeAuthorization(server, metadata, clientId, listener, state, signal);
    } finally {
      await listener.close();
    }
  }

  private async completeAuthorization(
    server: ResolvedMcpServerConfig & { transport: "http" },
    metadata: AuthorizationServerMetadata,
    clientId: string,
    listener: { redirectUri: string; waitForCode(signal?: AbortSignal): Promise<{ code: string; state: string }> },
    state: string,
    signal?: AbortSignal,
  ): Promise<AuthorizeResult> {
    const verifier = generateCodeVerifier();
    const challenge = generateCodeChallenge(verifier);

    const authUrl = buildAuthorizeUrl(metadata.authorizationEndpoint, {
      clientId,
      redirectUri: listener.redirectUri,
      codeChallenge: challenge,
      state,
    });

    // 尽力打开系统浏览器；失败不致命（authUrl 会透出给 UI 手动复制）。
    await this.browser.openExternal(authUrl).catch(() => {});

    // 等回调（用户在浏览器里完成授权）；signal 触发时取消。
    const callback = await listener.waitForCode(signal);
    if (callback.state !== state) {
      // 双重校验 state（receiver 已经过滤过，这里再兜底一次，防 CSRF）。
      throw new McpError("OAuth state mismatch.", "auth");
    }

    const token = await this.exchangeCode(metadata, {
      clientId,
      code: callback.code,
      verifier,
      redirectUri: listener.redirectUri,
    });
    saveOAuthToken(server.id, server.url, { ...token, clientId });

    return { accessToken: token.accessToken, authUrl };
  }

  private async exchangeCode(
    metadata: AuthorizationServerMetadata,
    input: { clientId: string; code: string; verifier: string; redirectUri: string },
  ): Promise<TokenResponse> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      client_id: input.clientId,
      redirect_uri: input.redirectUri,
      code_verifier: input.verifier,
    });
    return this.postTokenForm(metadata, body);
  }

  private async exchangeRefreshToken(
    metadata: AuthorizationServerMetadata,
    refreshToken: string,
    clientId?: string,
  ): Promise<TokenResponse> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    if (clientId) body.set("client_id", clientId);
    return this.postTokenForm(metadata, body);
  }

  private async postTokenForm(
    metadata: AuthorizationServerMetadata,
    body: URLSearchParams,
  ): Promise<TokenResponse> {
    let response: Response;
    try {
      response = await fetch(metadata.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body,
      });
    } catch (err) {
      throw new McpError(
        `Token request failed: ${err instanceof Error ? err.message : String(err)}`,
        "auth",
        err,
      );
    }

    const raw = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const desc = typeof raw.error_description === "string" ? raw.error_description : String(raw.error ?? response.status);
      throw new McpError(`Token endpoint returned ${response.status}: ${desc}`, "auth");
    }
    if (typeof raw.access_token !== "string") {
      throw new McpError("Token response is missing access_token.", "auth");
    }
    return {
      accessToken: raw.access_token,
      ...(typeof raw.refresh_token === "string" ? { refreshToken: raw.refresh_token } : {}),
      ...(typeof raw.expires_in === "number" ? { expiresIn: raw.expires_in } : {}),
    };
  }
}

/** 构造授权端点 URL（带 PKCE 参数）。 */
function buildAuthorizeUrl(
  endpoint: string,
  params: { clientId: string; redirectUri: string; codeChallenge: string; state: string },
): string {
  const url = new URL(endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}
