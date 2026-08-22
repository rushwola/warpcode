/**
 * v1.2.2 reference 写硬 deny 核心矩阵测试。
 *
 * 关键不变量：reference 路径写 → deny；任何 PermissionMode 包括 bypassPermissions 不放行。
 *
 * 覆盖：
 * 1. edit_file("@sdk/...") → deny
 * 2. write_file("@sdk/...") → deny
 * 3. bash "echo x > ~/.warpcode/repos/sdk/foo" → deny
 * 4. **bypassPermissions 模式下同样 deny**
 * 5. read_file("@sdk/...") → allow（读不受影响）
 * 6. edit_file("src/auth.ts")（workspace 路径）→ 正常 confirm（不被 reference deny 拦截）
 */
import { describe, expect, it } from "vitest";

import { PermissionGate } from "../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";

function gateWithAllowlist(allowlist: ReadonlySet<string>, mode: "default" | "bypassPermissions" = "default"): PermissionGate {
  const gate = new PermissionGate({ ...DEFAULT_PERMISSION_POLICY, mode });
  gate.setExternalDirectoryAllowlist(allowlist);
  return gate;
}

describe("PermissionGate reference violation (v1.2.2)", () => {
  const refRoots = new Set(["/home/user/sdk", "/Users/me/.warpcode/repos/github.com/org/repo@main"]);

  it("edit_file 命中 reference path → deny", () => {
    const gate = gateWithAllowlist(refRoots);
    const decision = gate.checkToolCall({
      toolName: "edit_file",
      toolInput: { path: "/home/user/sdk/src/auth.ts" },
      isReadOnly: false,
    });
    expect(decision.behavior).toBe("deny");
    expect(decision.decisionReason).toBe("tool_call_denied_external_directory_write");
  });

  it("write_file 命中 reference path → deny", () => {
    const gate = gateWithAllowlist(refRoots);
    const decision = gate.checkToolCall({
      toolName: "write_file",
      toolInput: { path: "/Users/me/.warpcode/repos/github.com/org/repo@main/README.md" },
      isReadOnly: false,
    });
    expect(decision.behavior).toBe("deny");
    expect(decision.decisionReason).toBe("tool_call_denied_external_directory_write");
  });

  it("bash 命令命中 reference → deny", () => {
    const gate = gateWithAllowlist(refRoots);
    const decision = gate.checkToolCall({
      toolName: "bash",
      toolInput: { command: "echo modified > /home/user/sdk/foo.txt" },
      isReadOnly: false,
    });
    expect(decision.behavior).toBe("deny");
    expect(decision.decisionReason).toBe("tool_call_denied_external_directory_write_bash");
  });

  it("bypassPermissions 模式下写 reference 仍然 deny", () => {
    const gate = gateWithAllowlist(refRoots, "bypassPermissions");
    const decision = gate.checkToolCall({
      toolName: "edit_file",
      toolInput: { path: "/home/user/sdk/src/auth.ts" },
      isReadOnly: false,
    });
    expect(decision.behavior).toBe("deny");
    expect(decision.decisionReason).toBe("tool_call_denied_external_directory_write");
  });

  it("read_file 命中 reference → allow（不受影响）", () => {
    const gate = gateWithAllowlist(refRoots);
    const decision = gate.checkToolCall({
      toolName: "read_file",
      toolInput: { path: "/home/user/sdk/src/auth.ts" },
      isReadOnly: true,
    });
    expect(decision.behavior).toBe("allow");
  });

  it("edit_file 走 workspace 路径正常 confirm（不被 reference 拦截）", () => {
    const gate = gateWithAllowlist(refRoots);
    const decision = gate.checkToolCall({
      toolName: "edit_file",
      toolInput: { path: "src/auth.ts" },
      isReadOnly: false,
    });
    expect(decision.behavior).not.toBe("deny");
    expect(decision.decisionReason).not.toMatch(/external_directory/);
  });

  it("allowlist 为空时所有工具走默认流程", () => {
    const gate = new PermissionGate(DEFAULT_PERMISSION_POLICY);
    const decision = gate.checkToolCall({
      toolName: "edit_file",
      toolInput: { path: "/home/user/sdk/src/auth.ts" },
      isReadOnly: false,
    });
    expect(decision.behavior).not.toBe("deny");
  });

  it("bash 命令不命中 reference → 不被 reference deny 拦截", () => {
    const gate = gateWithAllowlist(refRoots);
    const decision = gate.checkToolCall({
      toolName: "bash",
      toolInput: { command: "ls -la" },
      isReadOnly: false,
    });
    expect(decision.behavior).not.toBe("deny");
    expect(decision.decisionReason).not.toMatch(/external_directory/);
  });
});