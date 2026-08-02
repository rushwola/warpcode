import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadHooksConfig } from "../src/hooks/config.js";

const tempDirs: string[] = [];
const originalDisable = process.env.AGENT_LOOM_DISABLE_HOOKS;

afterEach(async () => {
  if (originalDisable === undefined) delete process.env.AGENT_LOOM_DISABLE_HOOKS;
  else process.env.AGENT_LOOM_DISABLE_HOOKS = originalDisable;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function workspaceWithConfig(value: unknown, raw = false): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "agentloom-hooks-config-"));
  tempDirs.push(root);
  await mkdir(path.join(root, ".agentloom"), { recursive: true });
  await writeFile(
    path.join(root, ".agentloom", "hooks.json"),
    raw ? String(value) : JSON.stringify(value),
    "utf8",
  );
  return root;
}

describe("loadHooksConfig", () => {
  it("returns empty config when file is absent or hooks are disabled", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "agentloom-hooks-config-"));
    tempDirs.push(empty);
    expect(await loadHooksConfig(empty)).toEqual({ hooks: {} });

    const configured = await workspaceWithConfig({
      hooks: { beforeModelRound: [{ hooks: [{ type: "command", command: "true" }] }] },
    });
    process.env.AGENT_LOOM_DISABLE_HOOKS = "1";
    expect(await loadHooksConfig(configured)).toEqual({ hooks: {} });
  });

  it("loads valid command hooks and matcher groups", async () => {
    const root = await workspaceWithConfig({
      hooks: {
        afterFileWrite: [{
          match: "edit_file|write_file",
          hooks: [{ type: "command", command: "./format.sh", timeout: 10_000 }],
        }],
      },
    });

    const config = await loadHooksConfig(root);
    expect(config.hooks?.afterFileWrite?.[0]).toEqual({
      match: "edit_file|write_file",
      hooks: [{ type: "command", command: "./format.sh", timeout: 10_000 }],
    });
  });

  it.each([
    ["bad JSON", "{", true, "Invalid hooks config"],
    ["unknown root field", { nope: true }, false, "unknown field"],
    ["unknown event", { hooks: { FutureEvent: [] } }, false, "unknown hook event"],
    ["empty matcher hooks", { hooks: { beforeModelRound: [{ hooks: [] }] } }, false, "non-empty array"],
    ["persisted callback", { hooks: { beforeModelRound: [{ hooks: [{ type: "callback", command: "x" }] }] } }, false, 'must be "command"'],
    ["empty command", { hooks: { beforeModelRound: [{ hooks: [{ type: "command", command: " " }] }] } }, false, "non-empty string"],
    ["unknown command field", { hooks: { beforeModelRound: [{ hooks: [{ type: "command", command: "true", async: true }] }] } }, false, "unknown field"],
    ["invalid timeout", { hooks: { beforeModelRound: [{ hooks: [{ type: "command", command: "true", timeout: 60_001 }] }] } }, false, "between 1 and 60000"],
    ["unanchored regex", { hooks: { beforeToolCall: [{ match: ".*file", hooks: [{ type: "command", command: "true" }] }] } }, false, "must be anchored"],
    ["invalid anchored regex", { hooks: { beforeToolCall: [{ match: "^[)$", hooks: [{ type: "command", command: "true" }] }] } }, false, "valid regular expression"],
  ])("rejects %s", async (_name, value, raw, expected) => {
    const root = await workspaceWithConfig(value, raw as boolean);
    await expect(loadHooksConfig(root)).rejects.toThrow(expected as string);
  });
});
