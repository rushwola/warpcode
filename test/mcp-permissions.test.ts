import { describe, expect, it } from "vitest";

import { PermissionGate } from "../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";
import type { PermissionPolicy, ResolvedPermissionRule } from "../src/permissions/types.js";

function gate(mode: PermissionPolicy["mode"] = "default", rules: ResolvedPermissionRule[] = []): PermissionGate {
  return new PermissionGate({ mode, rules });
}

const READ_ONLY_MCP = {
  toolName: "mcp__gh__search_issues",
  toolInput: { q: "bug" },
  isReadOnly: true,
  mcpServerId: "gh",
};
const WRITE_MCP = {
  toolName: "mcp__gh__create_issue",
  toolInput: { title: "x" },
  isReadOnly: false,
  mcpServerId: "gh",
};
const DESTRUCTIVE_MCP = {
  toolName: "mcp__gh__delete_repo",
  toolInput: { repo: "x" },
  isReadOnly: false,
  destructive: true,
  mcpServerId: "gh",
};

describe("MCP permission integration", () => {
  it("只读 MCP 工具在 default 模式自动放行", () => {
    const d = gate("default").checkToolCall(READ_ONLY_MCP);
    expect(d.behavior).toBe("allow");
  });

  it("非只读 MCP 工具默认 confirm", () => {
    const d = gate("default").checkToolCall(WRITE_MCP);
    expect(d.behavior).toBe("confirm");
  });

  it("destructiveHint 工具在 default 强制 confirm（即使 bypassPermissions 也不放行）", () => {
    expect(gate("default").checkToolCall(DESTRUCTIVE_MCP).behavior).toBe("confirm");
    const bypass = gate("bypassPermissions").checkToolCall(DESTRUCTIVE_MCP);
    expect(bypass.behavior).toBe("confirm");
    expect(bypass.decisionReason).toContain("destructive");
  });

  it("destructiveHint 工具在 dontAsk 下直接拒绝", () => {
    const d = gate("dontAsk").checkToolCall(DESTRUCTIVE_MCP);
    expect(d.behavior).toBe("deny");
  });

  it("plan 模式拒绝非只读 MCP 工具（早期短路）", () => {
    const d = gate("plan").checkToolCall(WRITE_MCP);
    expect(d.behavior).toBe("deny");
    // 只读 MCP 仍可在 plan 下探索。
    expect(gate("plan").checkToolCall(READ_ONLY_MCP).behavior).toBe("allow");
  });

  it("dontAsk 把非只读 MCP 工具的 confirm 降级为 deny", () => {
    expect(gate("dontAsk").checkToolCall(WRITE_MCP).behavior).toBe("deny");
  });

  it("acceptEdits 不放行任何 MCP 工具（EDIT_TOOLS 仅 edit_file/write_file）", () => {
    expect(gate("acceptEdits").checkToolCall(WRITE_MCP).behavior).toBe("confirm");
    expect(gate("acceptEdits").checkToolCall(DESTRUCTIVE_MCP).behavior).toBe("confirm");
  });

  it("本会话信任整个 server 后，其非破坏性工具直接放行", () => {
    const g = gate("default");
    expect(g.checkToolCall(WRITE_MCP).behavior).toBe("confirm");
    g.trustMcpServerForSession("gh");
    expect(g.checkToolCall(WRITE_MCP).behavior).toBe("allow");
    expect(g.isMcpServerTrustedForSession("gh")).toBe(true);
    // 破坏性工具仍强制确认，不被会话信任降级。
    expect(g.checkToolCall(DESTRUCTIVE_MCP).behavior).toBe("confirm");
  });

  it("显式 allow 规则放行非只读 MCP 工具", () => {
    const rule: ResolvedPermissionRule = {
      tool: "mcp__gh__create_issue",
      behavior: "allow",
      source: "config",
      sourceMode: "default",
    };
    expect(gate("default", [rule]).checkToolCall(WRITE_MCP).behavior).toBe("allow");
  });

  it("显式 deny 规则即使对 destructive 也优先拒绝", () => {
    const rule: ResolvedPermissionRule = {
      tool: "mcp__gh__delete_repo",
      behavior: "deny",
      source: "config",
      sourceMode: "default",
    };
    expect(gate("default", [rule]).checkToolCall(DESTRUCTIVE_MCP).behavior).toBe("deny");
  });

  it("通配规则 mcp__gh__* 命中该 server 下所有工具但不跨 server", () => {
    const rule: ResolvedPermissionRule = {
      tool: "mcp__gh__*",
      behavior: "allow",
      source: "config",
      sourceMode: "default",
    };
    const g = gate("default", [rule]);
    expect(g.checkToolCall(WRITE_MCP).behavior).toBe("allow");
    // 另一个 server 的同名后缀工具不被这条规则命中 → 仍 confirm。
    expect(
      g.checkToolCall({ ...WRITE_MCP, toolName: "mcp__other__create_issue", mcpServerId: "other" }).behavior,
    ).toBe("confirm");
  });

  it("通配 * 不跨越 __ 段边界（mcp__gh__* 不命中更深段）", () => {
    // 单层语义：mcp__gh__* 命中该 server 直属工具，但不匹配跨段名字。
    const rule: ResolvedPermissionRule = {
      tool: "mcp__gh__*",
      behavior: "deny",
      source: "config",
      sourceMode: "default",
    };
    const g = gate("default", [rule]);
    // 同段命中 → deny
    expect(g.checkToolCall({ ...WRITE_MCP, toolName: "mcp__gh__create_issue", mcpServerId: "gh" }).behavior).toBe("deny");
    // 含额外 __ 的更深段名不命中 → 走默认 confirm。
    expect(g.checkToolCall({ ...WRITE_MCP, toolName: "mcp__gh__nested__tool", mcpServerId: "gh" }).behavior).toBe("confirm");
  });
});
