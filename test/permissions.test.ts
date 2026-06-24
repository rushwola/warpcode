import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadPermissionPolicy } from "../src/permissions/config.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";
import { PermissionGate } from "../src/permissions/gate.js";
import type { PermissionPolicy } from "../src/permissions/types.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("PermissionGate", () => {
  it("allows read-only tools by default", () => {
    const gate = new PermissionGate(DEFAULT_PERMISSION_POLICY);

    expect(gate.checkToolCall({ toolName: "read_file", toolInput: {}, isReadOnly: true })).toMatchObject({
      behavior: "allow",
    });
  });

  it("asks for write tools in default mode", () => {
    const gate = new PermissionGate(DEFAULT_PERMISSION_POLICY);

    expect(gate.checkPreparedAction({ toolName: "edit_file", message: "Approve edit?" })).toMatchObject({
      behavior: "confirm",
    });
  });

  it("turns confirm into deny in dontAsk mode", () => {
    const gate = new PermissionGate(withMode("dontAsk"));

    expect(gate.checkPreparedAction({ toolName: "edit_file", message: "Approve edit?" })).toMatchObject({
      behavior: "deny",
    });
  });

  it("allows edit tools in acceptEdits mode", () => {
    const gate = new PermissionGate(withMode("acceptEdits"));

    expect(gate.checkPreparedAction({ toolName: "edit_file", message: "Approve edit?" })).toMatchObject({
      behavior: "allow",
    });
    expect(gate.checkPreparedAction({ toolName: "write_file", message: "Approve write?" })).toMatchObject({
      behavior: "allow",
    });
  });

  it("does not auto-allow bash in acceptEdits mode", () => {
    const gate = new PermissionGate(withMode("acceptEdits"));

    expect(gate.checkToolCall({ toolName: "bash", toolInput: { command: "npm test" }, isReadOnly: false })).toMatchObject({
      behavior: "confirm",
    });
  });

  it("allows ordinary confirms in bypassPermissions mode", () => {
    const gate = new PermissionGate(withMode("bypassPermissions"));

    expect(gate.checkToolCall({ toolName: "bash", toolInput: { command: "npm test" }, isReadOnly: false })).toMatchObject({
      behavior: "allow",
    });
  });

  it("asks for bash in default mode", () => {
    const gate = new PermissionGate(DEFAULT_PERMISSION_POLICY);

    expect(gate.checkToolCall({ toolName: "bash", toolInput: { command: "npm test" }, isReadOnly: false })).toMatchObject({
      behavior: "confirm",
    });
  });

  it("turns bash confirm into deny in dontAsk mode", () => {
    const gate = new PermissionGate(withMode("dontAsk"));

    expect(gate.checkToolCall({ toolName: "bash", toolInput: { command: "npm test" }, isReadOnly: false })).toMatchObject({
      behavior: "deny",
    });
  });

  it("asks for web tools in default mode", () => {
    const gate = new PermissionGate(DEFAULT_PERMISSION_POLICY);

    expect(gate.checkToolCall({ toolName: "web_search", toolInput: { query: "x" }, isReadOnly: false })).toMatchObject({
      behavior: "confirm",
    });
    expect(gate.checkToolCall({ toolName: "web_fetch", toolInput: { url: "https://x" }, isReadOnly: false })).toMatchObject({
      behavior: "confirm",
    });
  });

  it("turns web tools confirm into deny in dontAsk mode", () => {
    const gate = new PermissionGate(withMode("dontAsk"));

    expect(gate.checkToolCall({ toolName: "web_fetch", toolInput: { url: "https://x" }, isReadOnly: false })).toMatchObject({
      behavior: "deny",
    });
  });

  it("denies dangerous bash commands at tool-call time", () => {
    const gate = new PermissionGate(DEFAULT_PERMISSION_POLICY);

    expect(gate.checkToolCall({ toolName: "bash", toolInput: { command: "rm -rf /" }, isReadOnly: false })).toMatchObject({
      behavior: "deny",
      decisionReason: "tool_call_denied_dangerous",
    });
  });

  it("denies dangerous bash even in bypassPermissions mode (hard boundary)", () => {
    const gate = new PermissionGate(withMode("bypassPermissions"));

    expect(gate.checkToolCall({ toolName: "bash", toolInput: { command: "sudo rm foo" }, isReadOnly: false })).toMatchObject({
      behavior: "deny",
    });
    expect(gate.checkPreparedAction({ toolName: "bash", message: "x", command: "sudo rm foo" })).toMatchObject({
      behavior: "deny",
    });
  });

  it("forces confirm for network bash commands, not auto-allowed by bypassPermissions", () => {
    const gate = new PermissionGate(withMode("bypassPermissions"));

    expect(gate.checkPreparedAction({ toolName: "bash", message: "x", command: "curl https://example.com" })).toMatchObject({
      behavior: "confirm",
      decisionReason: "prepared_action_requires_confirmation_network",
    });
  });

  it("denies network bash commands in dontAsk mode", () => {
    const gate = new PermissionGate(withMode("dontAsk"));

    expect(gate.checkPreparedAction({ toolName: "bash", message: "x", command: "git push origin main" })).toMatchObject({
      behavior: "deny",
      decisionReason: "prepared_action_denied_network",
    });
  });

  it("keeps test/build bash commands smooth (confirm in default)", () => {
    const gate = new PermissionGate(DEFAULT_PERMISSION_POLICY);

    expect(gate.checkPreparedAction({ toolName: "bash", message: "x", command: "npm test" })).toMatchObject({
      behavior: "confirm",
    });
  });

  it("respects explicit config rules in bypassPermissions mode", () => {
    const policy: PermissionPolicy = {
      mode: "bypassPermissions",
      rules: [
        { tool: "edit_file", behavior: "confirm", source: "config", sourceMode: "bypassPermissions" },
        { tool: "edit_file", behavior: "confirm", source: "default" },
      ],
    };
    const gate = new PermissionGate(policy);

    expect(gate.checkPreparedAction({ toolName: "edit_file", message: "Approve edit?" })).toMatchObject({
      behavior: "confirm",
    });
  });

  it("keeps deny decisions in every mode", () => {
    const policy: PermissionPolicy = {
      mode: "bypassPermissions",
      rules: [{ tool: "bash", behavior: "deny", source: "config", sourceMode: "bypassPermissions" }],
    };
    const gate = new PermissionGate(policy);

    expect(gate.checkToolCall({ toolName: "bash", toolInput: { command: "rm -rf /" }, isReadOnly: false })).toMatchObject({
      behavior: "deny",
    });
  });
});

describe("loadPermissionPolicy", () => {
  it("uses the default policy when config is missing", async () => {
    const root = await createTempDir();

    await expect(loadPermissionPolicy(createWorkspace(root))).resolves.toEqual(DEFAULT_PERMISSION_POLICY);
  });

  it("loads project permission config", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, ".loopforge"));
    await writeFile(
      path.join(root, ".loopforge", "config.json"),
      JSON.stringify({
        permissions: {
          defaultMode: "acceptEdits",
          modes: {
            acceptEdits: {
              rules: [{ tool: "custom_tool", behavior: "deny" }],
            },
          },
        },
      }),
      "utf8",
    );

    const policy = await loadPermissionPolicy(createWorkspace(root));

    expect(policy.mode).toBe("acceptEdits");
    expect(policy.rules[0]).toEqual({
      tool: "custom_tool",
      behavior: "deny",
      source: "config",
      sourceMode: "acceptEdits",
    });
  });

  it("fails on invalid JSON config", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, ".loopforge"));
    await writeFile(path.join(root, ".loopforge", "config.json"), "{", "utf8");

    await expect(loadPermissionPolicy(createWorkspace(root))).rejects.toThrow("Invalid .loopforge/config.json");
  });

  it("only loads rules for the active mode", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, ".loopforge"));
    await writeFile(
      path.join(root, ".loopforge", "config.json"),
      JSON.stringify({
        permissions: {
          defaultMode: "acceptEdits",
          modes: {
            default: {
              rules: [{ tool: "default_only", behavior: "deny" }],
            },
            acceptEdits: {
              rules: [{ tool: "accept_only", behavior: "allow" }],
            },
          },
        },
      }),
      "utf8",
    );

    const policy = await loadPermissionPolicy(createWorkspace(root));

    expect(policy.rules).toContainEqual({
      tool: "accept_only",
      behavior: "allow",
      source: "config",
      sourceMode: "acceptEdits",
    });
    expect(policy.rules).not.toContainEqual({
      tool: "default_only",
      behavior: "deny",
      source: "config",
      sourceMode: "default",
    });
  });

  it("fails on invalid permission mode", async () => {
    const root = await createTempDir();
    await mkdir(path.join(root, ".loopforge"));
    await writeFile(
      path.join(root, ".loopforge", "config.json"),
      JSON.stringify({ permissions: { defaultMode: "super-yolo" } }),
      "utf8",
    );

    await expect(loadPermissionPolicy(createWorkspace(root))).rejects.toThrow("Invalid permissions.defaultMode");
  });
});

function withMode(mode: PermissionPolicy["mode"]): PermissionPolicy {
  return {
    mode,
    rules: [...DEFAULT_PERMISSION_POLICY.rules],
  };
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "loopforge-permissions-"));
  tempDirs.push(dir);
  return dir;
}
