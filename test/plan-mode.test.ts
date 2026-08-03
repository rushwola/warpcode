import { describe, expect, it } from "vitest";

import { PermissionGate } from "../src/permissions/gate.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";
import type { PermissionMode, PermissionPrompt } from "../src/permissions/types.js";
import { injectPlanModeNotice } from "../src/working-memory/plan-mode/inject.js";
import { assembleModelInput } from "../src/prompt/assembler.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { readFileTool } from "../src/tools/read-file.js";
import { editFileTool } from "../src/tools/edit-file.js";
import { createEnterPlanModeTool } from "../src/tools/enter-plan-mode.js";
import { createExitPlanModeTool } from "../src/tools/exit-plan-mode.js";
import { RunningSession } from "../src/session/running-session.js";
import type { SessionLog, SessionLogEvent } from "../src/persistence/session-log.js";
import type { LlmMessage } from "../src/llm/provider.js";

// ─── helpers ──────────────────────────────────────────────────────────────

function gateWithMode(mode: PermissionMode): PermissionGate {
  return new PermissionGate({ ...DEFAULT_PERMISSION_POLICY, mode });
}

function systemMsg(text: string): LlmMessage {
  return { id: "sys-1", role: "system", content: [{ type: "text", text }] };
}

function userMsg(text: string): LlmMessage {
  return { id: "u-1", role: "user", content: [{ type: "text", text }] };
}

// ─── PermissionGate: plan 短路 ────────────────────────────────────────────

describe("PermissionGate plan mode", () => {
  it("allows read-only tools in plan mode", () => {
    const gate = gateWithMode("plan");
    expect(
      gate.checkToolCall({ toolName: "read_file", toolInput: {}, isReadOnly: true }),
    ).toMatchObject({ behavior: "allow" });
    expect(
      gate.checkToolCall({ toolName: "update_todo", toolInput: {}, isReadOnly: true }),
    ).toMatchObject({ behavior: "allow" });
  });

  it("denies write tools at the tool-call stage in plan mode", () => {
    const gate = gateWithMode("plan");
    const decision = gate.checkToolCall({
      toolName: "edit_file",
      toolInput: { path: "a.ts" },
      isReadOnly: false,
    });
    expect(decision.behavior).toBe("deny");
    if (decision.behavior === "deny") {
      expect(decision.decisionReason).toBe("tool_call_denied_plan_mode");
      expect(decision.message).toMatch(/exit_plan_mode/);
    }
  });

  it("denies write tools at the prepared-action stage in plan mode", () => {
    const gate = gateWithMode("plan");
    expect(
      gate.checkPreparedAction({ toolName: "write_file", message: "Approve write?" }),
    ).toMatchObject({
      behavior: "deny",
      decisionReason: "prepared_action_denied_plan_mode",
    });
  });

  it("lets exit_plan_mode through to confirm (does not short-circuit)", () => {
    const gate = gateWithMode("plan");
    // checkToolCall 阶段：exit_plan_mode 标记 isReadOnly=true，正常 allow 进入 prepare
    expect(
      gate.checkToolCall({ toolName: "exit_plan_mode", toolInput: { plan: "x" }, isReadOnly: true }),
    ).toMatchObject({ behavior: "allow" });
    // prepared 阶段：exit_plan_mode 是 plan 模式下唯一允许进入 confirm 的 prepared action
    expect(
      gate.checkPreparedAction({ toolName: "exit_plan_mode", message: "📋 Plan to Implement" }),
    ).toMatchObject({ behavior: "confirm" });
  });

  it("still allows read-only bash in plan mode", () => {
    const gate = gateWithMode("plan");
    expect(
      gate.checkToolCall({
        toolName: "bash",
        toolInput: { command: "git status" },
        isReadOnly: false,
      }),
    ).toMatchObject({ behavior: "allow" });
  });
});

// ─── 模式切换与 prePlanMode 恢复 ──────────────────────────────────────────

describe("PermissionGate mode switching", () => {
  it("restores the pre-plan mode after a plan is approved", () => {
    const gate = gateWithMode("acceptEdits");
    expect(gate.getMode()).toBe("acceptEdits");

    gate.setMode("plan");
    expect(gate.getMode()).toBe("plan");

    // 模拟计划被批准：恢复到进入 plan 之前的 acceptEdits
    const restored = gate.restorePrePlanMode();
    expect(restored).toBe("acceptEdits");
    expect(gate.getMode()).toBe("acceptEdits");
  });

  it("defaults to default when restoring without a recorded pre-plan mode", () => {
    const gate = gateWithMode("plan");
    const restored = gate.restorePrePlanMode();
    expect(restored).toBe("default");
    expect(gate.getMode()).toBe("default");
  });

  it("clears prePlanMode when explicitly leaving plan via setMode (/normal)", () => {
    const gate = gateWithMode("acceptEdits");
    gate.setMode("plan");
    gate.setMode("default"); // 用户 /normal 强制退出
    // 此时不应该残留陈旧的 prePlanMode；再进入 plan 后恢复应回到 default
    gate.setMode("plan");
    expect(gate.restorePrePlanMode()).toBe("default");
  });
});

// ─── Plan Mode 提示注入 ───────────────────────────────────────────────────

describe("injectPlanModeNotice", () => {
  it("appends a plan-mode system message at the end", () => {
    const messages = [systemMsg("sys"), userMsg("hi")];
    const result = injectPlanModeNotice(messages);
    expect(result).toHaveLength(3);
    const last = result[result.length - 1];
    expect(last.role).toBe("system");
    expect(JSON.stringify(last.content)).toMatch(/Plan Mode/);
    // 不修改原数组
    expect(messages).toHaveLength(2);
  });
});

describe("assembleModelInput plan mode", () => {
  it("injects the plan-mode notice when mode is plan", () => {
    const registry = new ToolRegistry();
    registry.register(readFileTool);
    const input = assembleModelInput({
      staticSystemPrompt: systemMsg("You are an agent."),
      history: [userMsg("refactor auth")],
      contextWindowSize: 100_000,
      tools: registry,
      todos: [],
      mode: "plan",
    });
    const last = input.messages[input.messages.length - 1];
    expect(last.role).toBe("system");
    expect(JSON.stringify(last.content)).toMatch(/read-only/);
    expect(input.meta.injectedDynamicSections).toContain("plan-mode");
  });

  it("does not inject the plan-mode notice outside plan mode", () => {
    const registry = new ToolRegistry();
    registry.register(readFileTool);
    const input = assembleModelInput({
      staticSystemPrompt: systemMsg("You are an agent."),
      history: [userMsg("refactor auth")],
      contextWindowSize: 100_000,
      tools: registry,
      todos: [],
      mode: "default",
    });
    expect(input.meta.injectedDynamicSections).not.toContain("plan-mode");
  });
});

// ─── enter_plan_mode / exit_plan_mode 工具 ────────────────────────────────

describe("enter_plan_mode tool", () => {
  it("switches the gate to plan and returns guidance", async () => {
    const gate = gateWithMode("default");
    const tool = createEnterPlanModeTool(gate);
    expect(tool.isReadOnly).toBe(true);

    const result = await tool.run!({}, { workspace: {} as never, readTracker: {} as never });
    expect(result.isError).not.toBe(true);
    expect(result.content).toMatch(/Plan Mode/);
    expect(gate.getMode()).toBe("plan");
    expect(result.metadata).toMatchObject({ kind: "plan_mode_change", to: "plan" });
  });

  it("is idempotent when already in plan mode", async () => {
    const gate = gateWithMode("plan");
    const tool = createEnterPlanModeTool(gate);
    const result = await tool.run!({}, { workspace: {} as never, readTracker: {} as never });
    expect(result.content).toMatch(/already in Plan Mode/);
    // 不应该再次写 mode change metadata
    expect(result.metadata).toBeUndefined();
  });
});

describe("exit_plan_mode tool", () => {
  it("errors when not in plan mode", async () => {
    const gate = gateWithMode("default");
    const tool = createExitPlanModeTool(gate);
    await expect(
      tool.prepare!({ plan: "do something" }, { workspace: {} as never, readTracker: {} as never }),
    ).rejects.toThrow(/plan mode/i);
  });

  it("errors on empty plan", async () => {
    const gate = gateWithMode("plan");
    const tool = createExitPlanModeTool(gate);
    await expect(
      tool.prepare!({ plan: "   " }, { workspace: {} as never, readTracker: {} as never }),
    ).rejects.toThrow(/non-empty/);
  });

  it("builds a prompt carrying plan text and todos, and commit restores mode", async () => {
    const gate = gateWithMode("acceptEdits");
    gate.setMode("plan");

    const todos = [
      { content: "Step 1", status: "in_progress" as const, activeForm: "Step 1" },
      { content: "Step 2", status: "pending" as const, activeForm: "Step 2" },
    ];
    const sessionState = {
      todos: {
        getTodos: () => todos,
        setTodos: () => {},
      },
    };

    const tool = createExitPlanModeTool(gate);
    const prepared = await tool.prepare!(
      { plan: "Refactor auth in 2 steps." },
      { workspace: {} as never, readTracker: {} as never, sessionState },
    );

    const prompt = prepared.prompt as PermissionPrompt;
    expect(prompt.toolName).toBe("exit_plan_mode");
    expect(prompt.plan).toBe("Refactor auth in 2 steps.");
    expect(prompt.todos).toHaveLength(2);

    // 提交前仍在 plan 模式
    expect(gate.getMode()).toBe("plan");

    const committed = await prepared.commit();
    expect(committed.isError).not.toBe(true);
    expect(gate.getMode()).toBe("acceptEdits");
    expect(committed.metadata).toMatchObject({
      kind: "plan_mode_change",
      from: "plan",
      to: "acceptEdits",
      reason: "plan_approved",
    });
  });
});

// ─── Session 持久化：recordModeChange ─────────────────────────────────────

describe("RunningSession.recordModeChange", () => {
  it("writes a permission_mode_change event to the session log", async () => {
    const events: SessionLogEvent[] = [];
    const log: SessionLog = {
      id: "s1",
      filePath: "<memory>",
      write: async (event) => {
        events.push(event);
      },
      close: async () => {},
    };
    const session = new RunningSession("s1", log, 0, {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    }, process.cwd());

    await session.recordModeChange("default", "plan", "user_command");

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "permission_mode_change",
      from: "default",
      to: "plan",
      reason: "user_command",
    });
  });
});

// ─── 确保新工具可注册 ─────────────────────────────────────────────────────

describe("plan mode tools registration", () => {
  it("both tools register without name collisions", () => {
    const registry = new ToolRegistry();
    const gate = gateWithMode("default");
    // 模拟真实工具一起注册
    registry.register(readFileTool);
    registry.register(editFileTool);
    registry.register(createEnterPlanModeTool(gate));
    registry.register(createExitPlanModeTool(gate));
    expect(registry.get("enter_plan_mode")).toBeDefined();
    expect(registry.get("exit_plan_mode")).toBeDefined();
  });
});
