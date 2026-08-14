import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getApiKey,
  listCredentialIds,
  readAuthFile,
  setCredential,
  unsetCredential,
} from "../src/config/auth/store.js";
import { resolveCredential } from "../src/config/auth/resolve.js";
import { WarpcodeError } from "../src/utils/errors.js";

const isPosix = process.platform !== "win32";

function tempAuthFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "warpcode-auth-"));
  return join(dir, "auth.json");
}

describe("auth store", () => {
  let path: string;
  const cleanups: string[] = [];

  beforeEach(() => {
    path = tempAuthFile();
    cleanups.push(path);
  });

  afterEach(() => {
    for (const p of cleanups.splice(0)) {
      rmSync(p, { recursive: true, force: true });
    }
  });

  it("returns empty credentials when the file is absent", () => {
    expect(readAuthFile(path)).toEqual({ version: 1, credentials: {} });
  });

  it("writes credentials with 0600 permissions and reads them back", () => {
    setCredential("openai", "sk-test", path);
    expect(getApiKey("openai", path)).toBe("sk-test");
    expect(listCredentialIds(path)).toEqual(["openai"]);

    if (isPosix) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { statSync } = require("node:fs");
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  it("updates and deletes credentials", () => {
    setCredential("openai", "sk-1", path);
    setCredential("openai", "sk-2", path);
    expect(getApiKey("openai", path)).toBe("sk-2");

    unsetCredential("openai", path);
    expect(getApiKey("openai", path)).toBeUndefined();
    expect(listCredentialIds(path)).toEqual([]);
  });

  it.skipIf(!isPosix)("refuses to read when permissions are too broad", () => {
    setCredential("openai", "sk-test", path);
    chmodSync(path, 0o644);
    expect(() => readAuthFile(path)).toThrow(WarpcodeError);
    expect(() => readAuthFile(path)).toThrow(/600/);
  });

  it("rejects malformed JSON", () => {
    writeFileSync(path, "{ not json", "utf8");
    chmodSync(path, 0o600);
    expect(() => readAuthFile(path)).toThrow(/Invalid auth\.json/);
  });

  it("rejects empty id or key", () => {
    expect(() => setCredential("", "sk", path)).toThrow();
    expect(() => setCredential("openai", "", path)).toThrow();
  });
});

describe("resolveCredential", () => {
  const ENV_VAR = "WARPCODE_TEST_PROVIDER_KEY";
  let path: string;

  beforeEach(() => {
    path = tempAuthFile();
    delete process.env[ENV_VAR];
    delete process.env.WARPCODE_API_KEY_TESTPROVIDER;
  });

  it("treats providers with no env vars as keyless (e.g. ollama)", () => {
    expect(resolveCredential("ollama", [], true, path)).toEqual({ missingCredential: false });
  });

  it("reads the declared env var first", () => {
    process.env[ENV_VAR] = "from-env";
    const result = resolveCredential("testprovider", [ENV_VAR], false, path);
    expect(result.apiKey).toBe("from-env");
    expect(result.missingCredential).toBe(false);
  });

  it("falls back to WARPCODE_API_KEY_<ID>", () => {
    process.env.WARPCODE_API_KEY_TESTPROVIDER = "from-fallback";
    const result = resolveCredential("testprovider", [ENV_VAR], false, path);
    expect(result.apiKey).toBe("from-fallback");
  });

  it("falls back to auth.json when no env var is set", () => {
    setCredential("testprovider", "from-auth", path);
    const result = resolveCredential("testprovider", [ENV_VAR], false, path);
    expect(result.apiKey).toBe("from-auth");
  });

  it("still checks auth/fallback for a custom provider with no declared env", () => {
    setCredential("custom", "from-auth", path);
    const result = resolveCredential("custom", [], false, path);
    expect(result.apiKey).toBe("from-auth");
  });

  it("marks missing credential when nothing resolves", () => {
    const result = resolveCredential("testprovider", [ENV_VAR], false, path);
    expect(result).toEqual({ missingCredential: true });
  });

  it("does not read the legacy unsourced WARPCODE_API_KEY", () => {
    process.env.WARPCODE_API_KEY = "legacy-key";
    const result = resolveCredential("testprovider", [ENV_VAR], false, path);
    expect(result.missingCredential).toBe(true);
    delete process.env.WARPCODE_API_KEY;
  });
});
