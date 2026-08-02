import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HookExecutor } from "../src/hooks/executor.js";
import { HookRegistry } from "../src/hooks/registry.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentloom-hook-executor-"));
  tempDirs.push(dir);
  return dir;
}

describe("HookExecutor", () => {
  it("can skip untrusted project commands while still running runtime callbacks", async () => {
    const root = await createTempDir();
    const registry = new HookRegistry();
    registry.loadFromConfig({
      hooks: {
        afterFileWrite: [{ hooks: [{ type: "command", command: "exit 99" }] }],
      },
    });
    let callbackRuns = 0;
    registry.register("afterFileWrite", {
      type: "callback",
      name: "internal-audit",
      callback: async () => {
        callbackRuns++;
        return { rejected: false };
      },
    });

    const result = await new HookExecutor(registry, root).execute(
      "afterFileWrite",
      {},
      { mode: "observing", includeProjectHooks: false },
    );

    expect(callbackRuns).toBe(1);
    expect(result.executedCount).toBe(1);
    expect(result.results.map((entry) => entry.hookName)).toEqual(["internal-audit"]);
  });

  it("rejecting mode stops after the first failed command", async () => {
    const root = await createTempDir();
    const registry = new HookRegistry();
    registry.loadFromConfig({
      hooks: {
        beforeToolCall: [{ hooks: [
          { type: "command", command: "printf 'denied' >&2; exit 2" },
          { type: "command", command: "touch should-not-exist" },
        ] }],
      },
    });

    const result = await new HookExecutor(registry, root).execute(
      "beforeToolCall",
      { sessionId: "s", cwd: root, timestamp: "now" },
      { mode: "rejecting" },
    );

    expect(result.rejected).toBe(true);
    expect(result.reason).toContain("denied");
    expect(result.executedCount).toBe(1);
    expect(result.logs[0].outcome).toBe("rejected");
    await expect(readFile(path.join(root, "should-not-exist"))).rejects.toThrow();
  });

  it("observing mode records failures and continues", async () => {
    const root = await createTempDir();
    const registry = new HookRegistry();
    registry.loadFromConfig({
      hooks: {
        afterToolCall: [{ hooks: [
          { type: "command", command: "exit 1" },
          { type: "command", command: "printf ok" },
        ] }],
      },
    });

    const result = await new HookExecutor(registry, root).execute(
      "afterToolCall",
      {},
      { mode: "observing" },
    );

    expect(result.rejected).toBe(false);
    expect(result.executedCount).toBe(2);
    expect(result.logs.map((log) => log.outcome)).toEqual(["failed", "success"]);
  });

  it("passes context through stdin and hides AgentLoom secrets from child env", async () => {
    const root = await createTempDir();
    const registry = new HookRegistry();
    registry.loadFromConfig({
      hooks: {
        beforeModelRound: [{ hooks: [{
          type: "command",
          command: "node -e \"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const x=JSON.parse(s);process.stdout.write(x.roundIndex+':'+String(Boolean(process.env.AGENT_LOOM_API_KEY)))})\"",
        }] }],
      },
    });
    process.env.AGENT_LOOM_API_KEY = "sk-test-secret";

    const result = await new HookExecutor(registry, root).execute(
      "beforeModelRound",
      { roundIndex: 3 },
      { mode: "rejecting" },
    );

    expect(result.logs[0].stdoutPreview).toBe("3:false");
  });

  it("redacts secrets and caps command output", async () => {
    const root = await createTempDir();
    const registry = new HookRegistry();
    registry.loadFromConfig({
      hooks: {
        afterUserTurn: [{ hooks: [{
          type: "command",
          command: "node -e \"process.stdout.write('sk-1234567890abcdef'+'x'.repeat(70000))\"",
        }] }],
      },
    });

    const result = await new HookExecutor(registry, root).execute(
      "afterUserTurn",
      {},
      { mode: "observing" },
    );

    expect(result.logs[0].stdoutPreview).toContain("sk-***");
    expect(result.logs[0].stdoutPreview?.length).toBeLessThanOrEqual(500);
  });

  it("runtime callback hooks can reject only in rejecting mode", async () => {
    const root = await createTempDir();
    const registry = new HookRegistry();
    registry.register("beforeModelRound", {
      type: "callback",
      name: "guard",
      callback: async () => ({ rejected: true, reason: "guard failed" }),
    });
    registry.register("afterModelRound", {
      type: "callback",
      name: "observer",
      callback: async () => ({ rejected: true, reason: "observer failed" }),
    });
    const executor = new HookExecutor(registry, root);

    const rejecting = await executor.execute("beforeModelRound", {}, { mode: "rejecting" });
    const observing = await executor.execute("afterModelRound", {}, { mode: "observing" });

    expect(rejecting.rejected).toBe(true);
    expect(observing.rejected).toBe(false);
    expect(observing.results[0].error).toBe("observer failed");
  });

  it("uses matcher filtering and reports zero executions when none match", async () => {
    const root = await createTempDir();
    const registry = new HookRegistry();
    registry.loadFromConfig({
      hooks: {
        afterFileWrite: [{ match: "edit_file", hooks: [{ type: "command", command: "true" }] }],
      },
    });

    const result = await new HookExecutor(registry, root).execute(
      "afterFileWrite",
      {},
      { mode: "observing", matcher: "write_file" },
    );
    expect(result.executedCount).toBe(0);
  });

  it("times out runtime callback hooks", async () => {
    const root = await createTempDir();
    const registry = new HookRegistry();
    registry.register("beforeModelRound", {
      type: "callback",
      name: "slow-callback",
      timeout: 20,
      callback: () => new Promise(() => {}),
    });

    const result = await new HookExecutor(registry, root).execute(
      "beforeModelRound",
      {},
      { mode: "rejecting" },
    );
    expect(result.rejected).toBe(true);
    expect(result.logs[0].outcome).toBe("timeout");
  });

  it("times out and rejects a slow before hook", async () => {
    const root = await createTempDir();
    const registry = new HookRegistry();
    registry.loadFromConfig({
      hooks: {
        beforeModelRound: [{ hooks: [{
          type: "command",
          command: "node -e \"setTimeout(()=>{}, 1000)\"",
          timeout: 50,
        }] }],
      },
    });

    const result = await new HookExecutor(registry, root).execute(
      "beforeModelRound",
      {},
      { mode: "rejecting" },
    );
    expect(result.rejected).toBe(true);
    expect(result.logs[0].outcome).toBe("timeout");
  });
});
