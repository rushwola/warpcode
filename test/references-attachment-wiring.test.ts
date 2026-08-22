/**
 * v1.2.2 (PR-7 bugfix)：ReferenceNavigationService.attach() 把 `Map<name, absDir>`
 * 注入 workspace.setReferenceRoots——不能用 absDir→name 的 map，否则工具解析
 * `@<name>/...` 路径时报 "unknown reference"（UI 看着像 reference 没挂上）。
 *
 * 这个 bug 用户实测触发：warpcode.jsonc 里配了 my-sdk reference，但 read_file
 * "@my-sdk/..." 直接报 "unknown reference my-sdk; check the "references" array in warpcode.jsonc"。
 *
 * spec §7.2 明确规定 workspace.setReferenceRoots 接受 `name → absDir`：
 *   `resolveSafeReferencePath(referenceRoots, "@<name>/...")` 按 name 查 absDir。
 *
 * 但 ReferenceService.getAbsDirIndex() 返回的是 absDir→name（用于 PermissionGate
 * containment check），而 syncAttachment 错误地把它原样传给了 setReferenceRoots。
 *
 * 修复：ReferenceService 新增 getNameIndex() 返回 name→absDir；syncAttachment 分别用
 * 合适的 map 喂 workspace / gate / LSP / projectIndex。
 */
import { describe, expect, it } from "vitest";
import { createReferenceNavigationService } from "../src/runtime/reference-navigation.js";
import { resolveSafeReferencePath } from "../src/workspace/path-safety.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

describe("references attachment wiring (v1.2.2 PR-7 bugfix)", () => {
  it("setReferenceRoots receives name → absDir（@路径解析能命中）", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-ref-attach-"));
    try {
      const refs = [
        { name: "my-sdk", type: "local" as const, path: "/tmp/shared-sdk", description: "测试 SDK", hidden: false },
        { name: "my-docs", type: "local" as const, path: "/tmp/private-docs", description: "docs", hidden: false },
      ];

      const svc = createReferenceNavigationService(refs, { cwd: tmpDir });
      await svc.start();

      const roots = new Map<string, string>();
      const mockGate: any = { setExternalDirectoryAllowlist() {} };
      const mockWs: any = {
        root: tmpDir,
        setReferenceRoots(r: Map<string, string>) { for (const [k, v] of r.entries()) roots.set(k, v); },
        getReferenceRoots() { return roots; },
        resolvePath(p: string) {
          if (p.startsWith("@")) {
            const r = resolveSafeReferencePath(roots, p);
            return r.absolute;
          }
          return path.resolve(tmpDir, p);
        },
      };

      svc.attach(mockWs, mockGate);

      // 关键断言：map 必须按 name 查 absDir（@路径解析就靠这个）
      expect(roots.get("my-sdk")).toBe("/tmp/shared-sdk");
      expect(roots.get("my-docs")).toBe("/tmp/private-docs");

      // 端到端：@路径能解析到正确 absDir
      expect(mockWs.resolvePath("@my-sdk/src/workspace.ts")).toBe("/tmp/shared-sdk/src/workspace.ts");
      expect(mockWs.resolvePath("@my-docs/secret.md")).toBe("/tmp/private-docs/secret.md");

      await svc.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("getAbsDirIndex 仍返回 absDir → name（PermissionGate containment 检查用）", () => {
    // 这条契约不能改：PermissionGate.classifyPath 按 absDir 反查 name 来判定
    // "这个 absPath 落在哪个 reference 下"。两个 map 方向不同，不能合并。
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "warpcode-ref-idx-"));
    try {
      const refs = [
        { name: "sdk", type: "local" as const, path: "/tmp/shared-sdk", description: null, hidden: false },
      ];
      const svc = createReferenceNavigationService(refs, { cwd: tmpDir });
      void svc.start().then(async () => {
        const idx = svc.getAbsDirIndex();
        expect(idx.get("/tmp/shared-sdk")).toBe("sdk");
        // 反向（name → absDir）不该通过 getAbsDirIndex 暴露
        expect(idx.has("sdk")).toBe(false);
        await svc.stop();
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
