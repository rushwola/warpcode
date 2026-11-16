/**
 * 【α3 漂移锁测试】v1 test/secret-redaction.test.ts 的逐字移植：断言一条不改，
 * 仅把 import 指向 v2 搬运副本（理由见 safety 目录源文件头部）。
 */
import { describe, expect, it } from "vitest";

import { redactSecrets } from "../../../../src/v2/plugins/tool-meridian/safety/secret-redaction.js";

describe("redactSecrets", () => {
  it("redacts prefixed tokens but keeps the prefix hint", () => {
    const result = redactSecrets("key is sk-abc123def456ghi789");
    expect(result.redacted).toBe(true);
    expect(result.text).toContain("sk-***");
    expect(result.text).not.toContain("abc123def456");
  });

  it("redacts github tokens", () => {
    const result = redactSecrets("token ghp_0123456789abcdefABCDEF");
    expect(result.text).toContain("ghp_***");
    expect(result.text).not.toContain("0123456789abcdef");
  });

  it("redacts key=value secret assignments", () => {
    const result = redactSecrets("API_KEY=supersecretvalue123");
    expect(result.redacted).toBe(true);
    expect(result.text).not.toContain("supersecretvalue123");
    expect(result.text).toContain("API_KEY=");
  });

  it("redacts private key blocks", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEdummycontent\n-----END RSA PRIVATE KEY-----";
    const result = redactSecrets(pem);
    expect(result.redacted).toBe(true);
    expect(result.text).not.toContain("MIIEdummycontent");
  });

  it("leaves ordinary text untouched", () => {
    const result = redactSecrets("All 3 tests passed in 1.2s");
    expect(result.redacted).toBe(false);
    expect(result.text).toBe("All 3 tests passed in 1.2s");
  });
});
