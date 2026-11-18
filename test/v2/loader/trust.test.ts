/**
 * TrustGate 信任存储四态：文件缺失（空存储）、已记录且 hash 一致（信任）、
 * hash 漂移（不信任）、文件损坏（loud fail）；外加 0600 权限位与空文件兜底。
 */
import { describe, expect, it } from "vitest";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TrustGate } from "../../../src/v2/plugins/loader/trust.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

describe("v2 loader TrustGate 信任判定", () => {
  it("文件缺失：一律不信任且不产生文件", () => {
    const tmp = makeTmpWorkspace();
    try {
      const trustFile = tmp.path("trust.json");
      const gate = new TrustGate(trustFile);
      expect(gate.isTrusted("p", HASH_A)).toBe(false);
      expect(existsSync(trustFile)).toBe(false);
    } finally {
      tmp.cleanup();
    }
  });

  it("recordTrust 写盘：JSON 形状正确、权限 0600、新 gate 实例读到同一记录", () => {
    const tmp = makeTmpWorkspace();
    try {
      const trustFile = tmp.path(".warpcode", "plugins", "trust.json");
      new TrustGate(trustFile).recordTrust("p", HASH_A);

      expect(existsSync(trustFile)).toBe(true);
      // 0o600：属主读写，组与其他账号无权限。
      expect(statSync(trustFile).mode & 0o777).toBe(0o600);

      const parsed = JSON.parse(tmp.read(join(".warpcode", "plugins", "trust.json"))) as Record<
        string,
        { artifactHash: string; trustedAt: string }
      >;
      expect(parsed.p.artifactHash).toBe(HASH_A);
      expect(Number.isNaN(Date.parse(parsed.p.trustedAt))).toBe(false);

      // 模拟进程重启：新实例从同一路径加载，信任保持。
      expect(new TrustGate(trustFile).isTrusted("p", HASH_A)).toBe(true);
    } finally {
      tmp.cleanup();
    }
  });

  it("hash 漂移：记录存在但产物 hash 不一致时不信任（触发重新询问）", () => {
    const tmp = makeTmpWorkspace();
    try {
      const trustFile = tmp.path("trust.json");
      const gate = new TrustGate(trustFile);
      gate.recordTrust("p", HASH_A);
      expect(gate.isTrusted("p", HASH_B)).toBe(false);
      // 覆盖写后新 hash 可信、旧 hash 失效。
      gate.recordTrust("p", HASH_B);
      expect(gate.isTrusted("p", HASH_B)).toBe(true);
      expect(gate.isTrusted("p", HASH_A)).toBe(false);
    } finally {
      tmp.cleanup();
    }
  });

  it("不同插件名互不干扰", () => {
    const tmp = makeTmpWorkspace();
    try {
      const trustFile = tmp.path("trust.json");
      const gate = new TrustGate(trustFile);
      gate.recordTrust("alpha", HASH_A);
      expect(gate.isTrusted("beta", HASH_A)).toBe(false);
      expect(gate.isTrusted("alpha", HASH_A)).toBe(true);
    } finally {
      tmp.cleanup();
    }
  });

  it("β3：插件目录删除后残留的陈旧信任记录不损坏存储，新 gate 照常加载且判定可预期", () => {
    // 背景：pluginWorkspace.removePlugin 刻意不删 trust.json 记录（它绑 hash，
    // 目录消失后自然不再命中）。这里钉住该决策对 TrustGate 的安全性：
    // 陈旧条目必须被当成普通记录读取，而不是触发"信任记录损坏"。
    const tmp = makeTmpWorkspace();
    try {
      const trustFile = tmp.path(".warpcode", "plugins", "trust.json");
      const gate = new TrustGate(trustFile);
      gate.recordTrust("removed-plugin", HASH_A);
      gate.recordTrust("alive-plugin", HASH_B);

      // 模拟 removed-plugin 目录已被删除但记录保留：新进程重建 gate 不报错。
      const reopened = new TrustGate(trustFile);
      expect(reopened.isTrusted("removed-plugin", HASH_A)).toBe(true);
      expect(reopened.isTrusted("alive-plugin", HASH_B)).toBe(true);

      // 同名插件以不同 hash 回来（新代码）：陈旧记录不命中，按漂移走重新询问。
      expect(reopened.isTrusted("removed-plugin", HASH_B)).toBe(false);
    } finally {
      tmp.cleanup();
    }
  });

  it("空文件视为空存储；坏 JSON 与非对象顶层 loud fail（安全文件不静默忽略）", () => {
    const tmp = makeTmpWorkspace();
    try {
      const trustFile = tmp.path("trust.json");
      writeFileSync(trustFile, "  \n", "utf8");
      expect(new TrustGate(trustFile).isTrusted("p", HASH_A)).toBe(false);

      writeFileSync(trustFile, "{ broken", "utf8");
      expect(() => new TrustGate(trustFile).isTrusted("p", HASH_A)).toThrow(/信任记录损坏/);

      writeFileSync(trustFile, "[]", "utf8");
      expect(() => new TrustGate(trustFile).isTrusted("p", HASH_A)).toThrow(/形状非法/);
    } finally {
      tmp.cleanup();
    }
  });
});
