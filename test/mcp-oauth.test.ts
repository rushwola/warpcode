import { describe, expect, it, vi, afterEach } from "vitest";
import { McpOAuthManager } from "../src/mcp/oauth/flow.js";
import { generateCodeChallenge, generateCodeVerifier, generateState } from "../src/mcp/oauth/pkce.js";
import type { OAuthCallbackReceiver } from "../src/mcp/oauth/callback-receiver.js";
import type { BrowserOpener } from "../src/mcp/oauth/host-services.js";
import type { ResolvedMcpServerConfig } from "../src/config/types.js";
import { loadOAuthToken } from "../src/mcp/oauth/token-store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let tempHome: string | null = null;
const originalHome = process.env.HOME;
afterEach(() => {
  if (tempHome) {
    rmSync(tempHome, { recursive: true, force: true });
    tempHome = null;
  }
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
});

/** 把 HOME 重定向到临时目录，避免 OAuth 测试污染真实 auth.json。 */
function useTempHome(): string {
  tempHome = mkdtempSync(join(tmpdir(), "warpcode-home-"));
  process.env.HOME = tempHome;
  return tempHome;
}

const HTTP_SERVER: ResolvedMcpServerConfig = {
  transport: "http",
  id: "linear",
  source: "project-jsonc",
  url: "https://api.linear.app/mcp",
  headers: {},
  enabled: true,
  oauth: {},
};

/** 假回调接收器：start 后立刻用固定 code/state 完成，不真起端口。 */
function fakeReceiver(code: string, state: string): OAuthCallbackReceiver {
  return {
    async start(expectedState) {
      return {
        redirectUri: "http://127.0.0.1:54321/callback",
        async waitForCode() {
          return { code, state: expectedState };
        },
        async close() {},
      };
    },
  };
}

const noopBrowser: BrowserOpener = { async openExternal() {} };

/** 构造一个假 fetch：按 URL 返回 metadata / token。捕获 authorize URL 用不到（在浏览器里）。 */
function fakeFetch(responses: {
  metadata?: Record<string, unknown>;
  token?: Record<string, unknown>;
  tokenStatus?: number;
}): { fetch: typeof fetch; tokenBodies: URLSearchParams[] } {
  const tokenBodies: URLSearchParams[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes(".well-known/oauth-authorization-server")) {
      return new Response(JSON.stringify(responses.metadata), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/token")) {
      if (init?.body) tokenBodies.push(new URLSearchParams(init.body as string));
      return new Response(JSON.stringify(responses.token), {
        status: responses.tokenStatus ?? 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetch: fetchImpl, tokenBodies };
}

describe("OAuth PKCE primitives", () => {
  it("生成 64 字符 verifier 且 challenge 是 BASE64URL(SHA256)", () => {
    const verifier = generateCodeVerifier();
    expect(verifier).toHaveLength(64);
    const challenge = generateCodeChallenge(verifier);
    // BASE64URL 无填充，只含 [A-Za-z0-9_-]
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(challenge).not.toContain("=");
    // 同输入稳定
    expect(generateCodeChallenge(verifier)).toBe(challenge);
  });

  it("state 每次不同", () => {
    expect(generateState()).not.toBe(generateState());
  });
});

describe("McpOAuthManager.authorize", () => {
  it("静态 clientId：发现 metadata → 开浏览器 → 回调 → 换 token（带 PKCE verifier）", async () => {
    const server: ResolvedMcpServerConfig = {
      ...HTTP_SERVER,
      oauth: { clientId: "test-client" },
    };
    const { fetch: fetchImpl, tokenBodies } = fakeFetch({
      metadata: {
        issuer: "https://api.linear.app",
        authorization_endpoint: "https://api.linear.app/oauth/authorize",
        token_endpoint: "https://api.linear.app/oauth/token",
      },
      token: {
        access_token: "access-123",
        refresh_token: "refresh-456",
        expires_in: 3600,
      },
    });
    const browser = { openExternal: vi.fn().mockResolvedValue(undefined) };

    // 重定向 HOME，让令牌写到临时 auth.json，不污染真实凭证。
    const home = useTempHome();
    const manager = new McpOAuthManager({
      oauthReceiver: fakeReceiver("auth-code", "state-x"),
      browserOpener: browser,
    });

    vi.stubGlobal("fetch", fetchImpl);
    try {
      const result = await manager.authorize(server);
      expect(browser.openExternal).toHaveBeenCalledOnce();
      const openedUrl = browser.openExternal.mock.calls[0][0] as string;
      expect(openedUrl).toContain("code_challenge=");
      expect(openedUrl).toContain("code_challenge_method=S256");
      expect(openedUrl).toContain("client_id=test-client");
      expect(openedUrl).toContain("state=");

      const tokenBody = tokenBodies[0];
      expect(tokenBody.get("grant_type")).toBe("authorization_code");
      expect(tokenBody.get("code")).toBe("auth-code");
      expect(tokenBody.get("client_id")).toBe("test-client");
      expect(tokenBody.get("code_verifier")).toHaveLength(64);
      expect(result.authUrl).toBe(openedUrl);

      // 令牌应已落盘到临时 HOME 下的 auth.json。
      const stored = loadOAuthToken("linear", server.url);
      expect(stored?.accessToken).toBe("access-123");
      expect(stored?.refreshToken).toBe("refresh-456");
      expect(stored?.expiresAt).toBeTruthy();
      expect(stored?.clientId).toBe("test-client");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("getAuthHeader：有效令牌直接返回 Bearer；临近过期走 refresh_token 续期", async () => {
    useTempHome();
    const server: ResolvedMcpServerConfig = { ...HTTP_SERVER, oauth: { clientId: "c" } };

    // 预先存一个 30s 后过期的令牌（落在 60s 提前刷新窗口内）。
    const { saveOAuthToken } = await import("../src/mcp/oauth/token-store.js");
    saveOAuthToken("linear", server.url, {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresIn: 30,
      clientId: "c",
    });

    const { fetch: fetchImpl, tokenBodies } = fakeFetch({
      metadata: {
        issuer: "https://api.linear.app",
        authorization_endpoint: "https://api.linear.app/oauth/authorize",
        token_endpoint: "https://api.linear.app/oauth/token",
      },
      token: { access_token: "new-access", refresh_token: "new-refresh", expires_in: 7200 },
    });
    const manager = new McpOAuthManager({ oauthReceiver: fakeReceiver("x", "y"), browserOpener: noopBrowser });
    vi.stubGlobal("fetch", fetchImpl);
    try {
      const header = await manager.getAuthHeader(server);
      expect(header).toBe("Bearer new-access");
      // 确认走的是 refresh grant，且带了 refresh_token。
      expect(tokenBodies[0].get("grant_type")).toBe("refresh_token");
      expect(tokenBodies[0].get("refresh_token")).toBe("old-refresh");
      const stored = loadOAuthToken("linear", server.url);
      expect(stored?.accessToken).toBe("new-access");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("getAuthHeader：无令牌时返回 null（由调用方转 needs-auth，不自动弹浏览器）", async () => {
    useTempHome();
    const manager = new McpOAuthManager({ oauthReceiver: fakeReceiver("x", "y"), browserOpener: noopBrowser });
    await expect(manager.getAuthHeader(HTTP_SERVER)).resolves.toBeNull();
  });

  it("token endpoint 返回错误时抛 McpError(auth)", async () => {
    const server: ResolvedMcpServerConfig = { ...HTTP_SERVER, oauth: { clientId: "c" } };
    const { fetch: fetchImpl } = fakeFetch({
      metadata: {
        issuer: "https://as.example.com",
        authorization_endpoint: "https://as.example.com/authorize",
        token_endpoint: "https://as.example.com/token",
      },
      token: { error: "invalid_grant", error_description: "code expired" },
      tokenStatus: 400,
    });
    const manager = new McpOAuthManager({
      oauthReceiver: fakeReceiver("bad", "s"),
      browserOpener: noopBrowser,
    });
    vi.stubGlobal("fetch", fetchImpl);
    try {
      await expect(manager.authorize(server)).rejects.toThrow(/code expired/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
