import { describe, expect, it } from "vitest";

import { HookRegistry } from "../src/hooks/registry.js";
import type { HooksConfig } from "../src/hooks/types.js";

describe("HookRegistry", () => {
  it("preserves project config order and matcher metadata", () => {
    const config: HooksConfig = {
      hooks: {
        beforeToolCall: [
          { match: "bash", hooks: [{ type: "command", command: "first" }] },
          { hooks: [{ type: "command", command: "global" }] },
          { match: "bash|edit_file", hooks: [{ type: "command", command: "third" }] },
        ],
      },
    };
    const registry = new HookRegistry();
    registry.loadFromConfig(config);

    expect(registry.match("beforeToolCall", "bash").map((entry) => entry.hook)).toEqual([
      { type: "command", command: "first" },
      { type: "command", command: "global" },
      { type: "command", command: "third" },
    ]);
    expect(registry.listAll()).toEqual([
      { event: "beforeToolCall", command: "first", match: "bash" },
      { event: "beforeToolCall", command: "global" },
      { event: "beforeToolCall", command: "third", match: "bash|edit_file" },
    ]);
  });

  it("supports exact, pipe and anchored-regex matching", () => {
    const registry = new HookRegistry();
    registry.register("beforeToolCall", { type: "callback", name: "exact", callback: async () => ({ rejected: false }) }, "bash");
    registry.register("beforeToolCall", { type: "callback", name: "pipe", callback: async () => ({ rejected: false }) }, "edit_file|write_file");
    registry.register("beforeToolCall", { type: "callback", name: "regex", callback: async () => ({ rejected: false }) }, "^.*_file$");
    registry.register("beforeToolCall", { type: "callback", name: "all", callback: async () => ({ rejected: false }) });

    expect(registry.match("beforeToolCall", "bash").map((entry) => entry.hook.type === "callback" && entry.hook.name)).toEqual(["exact", "all"]);
    expect(registry.match("beforeToolCall", "edit_file").map((entry) => entry.hook.type === "callback" && entry.hook.name)).toEqual(["pipe", "regex", "all"]);
  });

  it("lists only project hooks matching the current lifecycle boundary", () => {
    const registry = new HookRegistry();
    registry.loadFromConfig({
      hooks: {
        afterFileWrite: [
          { match: "edit_file", hooks: [{ type: "command", command: "format-edit" }] },
          { match: "write_file", hooks: [{ type: "command", command: "format-write" }] },
        ],
      },
    });
    registry.register("afterFileWrite", {
      type: "callback",
      name: "internal-audit",
      callback: async () => ({ rejected: false }),
    }, "write_file");

    expect(registry.listMatchingProjectHooks("afterFileWrite", "write_file")).toEqual([
      { event: "afterFileWrite", command: "format-write", match: "write_file" },
    ]);
    expect(registry.listMatchingProjectHooks("afterFileWrite", "bash")).toEqual([]);
  });

  it("keeps runtime callbacks separate from project trust summaries", () => {
    const registry = new HookRegistry();
    registry.register("afterUserTurn", {
      type: "callback",
      name: "internal-audit",
      callback: async () => ({ rejected: false }),
    });

    expect(registry.hasAny()).toBe(true);
    expect(registry.hasProjectHooks()).toBe(false);
    expect(registry.listAll()).toEqual([]);
  });

  it("reloading project config replaces project hooks without removing runtime hooks", () => {
    const registry = new HookRegistry();
    registry.register("afterUserTurn", {
      type: "callback",
      name: "runtime",
      callback: async () => ({ rejected: false }),
    });
    registry.loadFromConfig({
      hooks: { afterUserTurn: [{ hooks: [{ type: "command", command: "one" }] }] },
    });
    registry.loadFromConfig({
      hooks: { afterUserTurn: [{ hooks: [{ type: "command", command: "two" }] }] },
    });

    const hooks = registry.match("afterUserTurn");
    expect(hooks.map((entry) => entry.hook.type === "command" ? entry.hook.command : entry.hook.name)).toEqual(["two", "runtime"]);
  });
});
