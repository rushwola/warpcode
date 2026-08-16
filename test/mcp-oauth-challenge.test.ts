import { describe, expect, it } from "vitest";

import {
  hasBearerChallenge,
  parseWwwAuthenticate,
} from "../src/mcp/oauth/challenge.js";

describe("parseWwwAuthenticate", () => {
  it("解析单个 Bearer challenge（RFC 9728 形态）", () => {
    const header =
      'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource", resource="https://api.example.com"';
    const challenges = parseWwwAuthenticate(header);
    expect(challenges).toHaveLength(1);
    expect(challenges[0].scheme).toBe("bearer");
    expect(challenges[0].params["resource_metadata"]).toBe(
      "https://api.example.com/.well-known/oauth-protected-resource",
    );
    expect(challenges[0].params["resource"]).toBe("https://api.example.com");
  });

  it("区分多 challenge：Bearer ... 与 Basic ...（逗号不切到引号内）", () => {
    const header =
      'Bearer resource_metadata="https://a/x,y", realm="x,y", Basic realm="api"';
    const challenges = parseWwwAuthenticate(header);
    expect(challenges).toHaveLength(2);
    expect(challenges[0].scheme).toBe("bearer");
    expect(challenges[0].params["resource_metadata"]).toBe("https://a/x,y");
    expect(challenges[0].params["realm"]).toBe("x,y");
    expect(challenges[1].scheme).toBe("basic");
    expect(challenges[1].params["realm"]).toBe("api");
  });

  it("处理无参数的裸 scheme", () => {
    const challenges = parseWwwAuthenticate("Bearer");
    expect(challenges).toEqual([{ scheme: "bearer", params: {} }]);
  });

  it("容忍参数值不带引号", () => {
    // RFC 7235 auth-params 用逗号分隔；这里混合带引号与不带引号的值。
    const challenges = parseWwwAuthenticate('Bearer realm=api, error="invalid_token"');
    expect(challenges[0].params["realm"]).toBe("api");
    expect(challenges[0].params["error"]).toBe("invalid_token");
  });
});

describe("hasBearerChallenge", () => {
  it("Bearer 时为 true", () => {
    expect(hasBearerChallenge('Bearer realm="x"')).toBe(true);
  });
  it("Basic/Digest 时为 false", () => {
    expect(hasBearerChallenge('Basic realm="x"')).toBe(false);
  });
  it("undefined/空为 false", () => {
    expect(hasBearerChallenge(undefined)).toBe(false);
    expect(hasBearerChallenge("")).toBe(false);
  });
});
