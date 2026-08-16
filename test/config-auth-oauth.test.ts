import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getApiKey,
  getOAuthCredential,
  readAuthFile,
  setCredential,
  setOAuthCredential,
  unsetCredential,
} from "../src/config/auth/store.js";
import { WarpcodeError } from "../src/utils/errors.js";

describe("auth store — oauth credentials (v1.0 MCP)", () => {
  let path: string;
  const cleanups: string[] = [];

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "warpcode-oauth-"));
    path = join(dir, "auth.json");
    cleanups.push(path);
  });

  afterEach(() => {
    for (const p of cleanups.splice(0)) {
      rmSync(p, { recursive: true, force: true });
    }
  });

  it("round-trips an oauth credential with all optional fields", () => {
    setOAuthCredential(
      "oauth:linear",
      {
        type: "oauth",
        accessToken: "access-123",
        refreshToken: "refresh-456",
        expiresAt: "2026-01-01T00:00:00.000Z",
        clientId: "client-abc",
        serverUrl: "https://mcp.linear.app",
      },
      path,
    );

    const cred = getOAuthCredential("oauth:linear", path);
    expect(cred).toMatchObject({
      type: "oauth",
      accessToken: "access-123",
      refreshToken: "refresh-456",
      clientId: "client-abc",
      serverUrl: "https://mcp.linear.app",
    });
  });

  it("getOAuthCredential returns undefined for an api_key id", () => {
    setCredential("plain", "secret", path);
    expect(getOAuthCredential("plain", path)).toBeUndefined();
  });

  it("getApiKey does not return oauth secrets", () => {
    setOAuthCredential(
      "oauth:x",
      { type: "oauth", accessToken: "tok", serverUrl: "https://x" },
      path,
    );
    expect(getApiKey("oauth:x", path)).toBeUndefined();
  });

  it("rejects empty accessToken or serverUrl", () => {
    expect(() =>
      setOAuthCredential("oauth:x", { type: "oauth", accessToken: "", serverUrl: "https://x" }, path),
    ).toThrow(WarpcodeError);
    expect(() =>
      setOAuthCredential("oauth:x", { type: "oauth", accessToken: "tok", serverUrl: "  " }, path),
    ).toThrow(WarpcodeError);
  });

  it("writes the file with 0600 permissions", () => {
    setOAuthCredential(
      "oauth:x",
      { type: "oauth", accessToken: "tok", serverUrl: "https://x" },
      path,
    );
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  it("unsetCredential removes oauth credentials too", () => {
    setOAuthCredential(
      "oauth:x",
      { type: "oauth", accessToken: "tok", serverUrl: "https://x" },
      path,
    );
    unsetCredential("oauth:x", path);
    expect(readAuthFile(path).credentials).toEqual({});
  });

  it("rejects a legacy oauth shape (old 'access' field) on read", () => {
    // 直接写一个旧形状文件，验证 readAuthFile 严格校验（零存量，无迁移）。
    const { writeFileSync } = require("node:fs");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        credentials: { "oauth:old": { type: "oauth", access: "legacy" } },
      }),
      { mode: 0o600 },
    );
    chmodSync(path, 0o600);
    expect(() => readAuthFile(path)).toThrow(/accessToken/);
  });
});
