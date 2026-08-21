/**
 * v1.2.1 PR 4：workspaceActivity 状态 + 动态注入。
 *
 * 覆盖：
 *  - formatRelativeTime 4 个时间档（just now / min / hr / d）
 *  - injectWorkspaceActivity null / 仅 active / 仅 recent / both / identity 守卫
 *  - assembleModelInput 集成：workspaceActivity 注入 → injectedDynamicSections 含 "workspace-activity"
 *  - 段格式 fencing（<workspace_activity>...</workspace_activity>）
 *  - recentFiles 截断到 8 条
 */
import { describe, expect, it } from "vitest";

import { injectWorkspaceActivity } from "../src/prompt/workspace-activity/inject.js";
import { formatRelativeTime } from "../src/prompt/workspace-activity/format.js";
import { assembleModelInput } from "../src/prompt/assembler.js";
import type { LlmMessage } from "../src/llm/provider.js";
import type { WorkspaceActivity } from "../src/runtime/types.js";

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;
const HR = 60 * MIN;
const DAY = 24 * HR;

function message(id: string, text: string): LlmMessage {
  return { id, role: "user", content: [{ type: "text", text }] };
}

/* ------------------------------------------------------------------ *
 * formatRelativeTime
 * ------------------------------------------------------------------ */

describe("formatRelativeTime", () => {
  it("returns 'just now' for < 60s", () => {
    expect(formatRelativeTime(NOW - 30 * 1000, NOW)).toBe("just now");
  });

  it("returns 'X min ago' for 1..60 min", () => {
    expect(formatRelativeTime(NOW - 5 * MIN, NOW)).toBe("5 min ago");
    expect(formatRelativeTime(NOW - 59 * MIN, NOW)).toBe("59 min ago");
  });

  it("returns 'X hr ago' for 1..24 hr", () => {
    expect(formatRelativeTime(NOW - 2 * HR, NOW)).toBe("2 hr ago");
    expect(formatRelativeTime(NOW - 23 * HR, NOW)).toBe("23 hr ago");
  });

  it("returns 'X d ago' for > 24 hr", () => {
    expect(formatRelativeTime(NOW - 2 * DAY, NOW)).toBe("2 d ago");
    expect(formatRelativeTime(NOW - 7 * DAY, NOW)).toBe("7 d ago");
  });

  it("returns 'just now' for future openedAt (clock skew)", () => {
    expect(formatRelativeTime(NOW + 5 * MIN, NOW)).toBe("just now");
  });
});

/* ------------------------------------------------------------------ *
 * injectWorkspaceActivity
 * ------------------------------------------------------------------ */

describe("injectWorkspaceActivity", () => {
  const baseMessages: LlmMessage[] = [message("u1", "hi")];

  it("returns original array when activity is null", () => {
    const result = injectWorkspaceActivity(baseMessages, null, NOW);
    expect(result).toBe(baseMessages);
  });

  it("returns original array when both activeEditor and recentFiles are empty", () => {
    const result = injectWorkspaceActivity(baseMessages, { activeEditor: null, recentFiles: [] }, NOW);
    expect(result).toBe(baseMessages);
  });

  it("appends section with active editor only", () => {
    const activity: WorkspaceActivity = {
      activeEditor: { path: "src/auth/login.ts", languageId: "typescript", line: 42, column: 8 },
      recentFiles: [],
    };
    const result = injectWorkspaceActivity(baseMessages, activity, NOW);
    expect(result.length).toBe(baseMessages.length + 1);
    const last = result[result.length - 1]!;
    expect(last.role).toBe("system");
    const text = (last.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("<workspace_activity>");
    expect(text).toContain("Active editor: src/auth/login.ts:42 (typescript)");
    expect(text).not.toContain("Recently opened");
  });

  it("appends section with recent files only", () => {
    const activity: WorkspaceActivity = {
      activeEditor: null,
      recentFiles: [
        { path: "a.ts", openedAt: NOW - 5 * MIN },
        { path: "b.ts", openedAt: NOW - 2 * HR },
      ],
    };
    const result = injectWorkspaceActivity(baseMessages, activity, NOW);
    const text = (result[result.length - 1]!.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("Recently opened:");
    expect(text).toContain("a.ts (5 min ago)");
    expect(text).toContain("b.ts (2 hr ago)");
    expect(text).not.toContain("Active editor");
  });

  it("renders both active and recent when both present", () => {
    const activity: WorkspaceActivity = {
      activeEditor: { path: "x.ts", languageId: "typescript", line: 1, column: 0 },
      recentFiles: [{ path: "y.ts", openedAt: NOW - 1 * MIN }],
    };
    const result = injectWorkspaceActivity(baseMessages, activity, NOW);
    const text = (result[result.length - 1]!.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("Active editor: x.ts:1 (typescript)");
    expect(text).toContain("y.ts (1 min ago)");
  });

  it("caps recent files at 8 entries", () => {
    const activity: WorkspaceActivity = {
      activeEditor: null,
      recentFiles: Array.from({ length: 20 }, (_, i) => ({
        path: `f${i}.ts`,
        openedAt: NOW - (i + 1) * MIN,
      })),
    };
    const result = injectWorkspaceActivity(baseMessages, activity, NOW);
    const text = (result[result.length - 1]!.content[0] as { type: "text"; text: string }).text;
    // 应该出现 8 条
    const matches = text.match(/f\d+\.ts/g) ?? [];
    expect(matches.length).toBe(8);
    // 最近的 8 条：f0..f7
    expect(text).toContain("f0.ts");
    expect(text).toContain("f7.ts");
    // 不应出现第 8 条之后
    expect(text).not.toContain("f8.ts");
  });

  it("output maintains append-to-end order (after assistant tool_use pair would be)", () => {
    // 现有 4 个动态注入器注释都强调"末尾 append"——避免破坏 OpenAI tool_use+tool_result 配对。
    const activity: WorkspaceActivity = {
      activeEditor: { path: "x.ts", languageId: "typescript", line: 1, column: 0 },
      recentFiles: [],
    };
    const result = injectWorkspaceActivity(baseMessages, activity, NOW);
    // 新消息在原 [u1] 之后
    expect(result[0]!.id).toBe("u1");
    const last = result[result.length - 1]!;
    expect(last.role).toBe("system");
  });
});

/* ------------------------------------------------------------------ *
 * assembleModelInput 集成
 * ------------------------------------------------------------------ */

describe("assembleModelInput — workspaceActivity integration", () => {
  const staticSystemPrompt: LlmMessage = {
    id: "sys",
    role: "system",
    content: [{ type: "text", text: "you are warpcode" }],
  };

  const mockTools = {
    toLlmToolDefinitions: () => [],
  } as never;

  it("does NOT inject workspace-activity when workspaceActivity is null", () => {
    const result = assembleModelInput({
      staticSystemPrompt,
      history: [],
      contextWindowSize: 100000,
      tools: mockTools,
      todos: [],
      mode: "default",
      workspaceActivity: null,
    });
    expect(result.meta.injectedDynamicSections).not.toContain("workspace-activity");
  });

  it("does NOT inject workspace-activity when workspaceActivity is undefined", () => {
    const result = assembleModelInput({
      staticSystemPrompt,
      history: [],
      contextWindowSize: 100000,
      tools: mockTools,
      todos: [],
      mode: "default",
      // workspaceActivity 不传
    });
    expect(result.meta.injectedDynamicSections).not.toContain("workspace-activity");
  });

  it("injects workspace-activity when activeEditor is set", () => {
    const activity: WorkspaceActivity = {
      activeEditor: { path: "tsconfig.json", languageId: "json", line: 1, column: 0 },
      recentFiles: [],
    };
    const result = assembleModelInput({
      staticSystemPrompt,
      history: [],
      contextWindowSize: 100000,
      tools: mockTools,
      todos: [],
      mode: "default",
      workspaceActivity: activity,
      workspaceActivityNow: 1_700_000_000_000,
    });
    expect(result.meta.injectedDynamicSections).toContain("workspace-activity");
    // 找包含 <workspace_activity> 的消息
    const msgs = result.messages;
    const sectionMsg = msgs.find((m) => {
      if (m.role !== "system") return false;
      const c = m.content[0];
      return c?.type === "text" && c.text.includes("<workspace_activity>");
    });
    expect(sectionMsg).toBeDefined();
  });

  it("uses provided workspaceActivityNow for time rendering", () => {
    const FIXED_NOW = 1_700_000_000_000;
    const activity: WorkspaceActivity = {
      activeEditor: null,
      recentFiles: [{ path: "stale.ts", openedAt: FIXED_NOW - 5 * MIN }],
    };
    const result = assembleModelInput({
      staticSystemPrompt,
      history: [],
      contextWindowSize: 100000,
      tools: mockTools,
      todos: [],
      mode: "default",
      workspaceActivity: activity,
      workspaceActivityNow: FIXED_NOW,
    });
    const sectionMsg = result.messages.find((m) => {
      if (m.role !== "system") return false;
      const c = m.content[0];
      return c?.type === "text" && c.text.includes("<workspace_activity>");
    });
    expect(sectionMsg).toBeDefined();
    const text = (sectionMsg!.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("5 min ago");
  });

  it("coexists with other dynamic sections (todo / plan-mode / workspace-diagnostics)", () => {
    const activity: WorkspaceActivity = {
      activeEditor: { path: "x.ts", languageId: "typescript", line: 1, column: 0 },
      recentFiles: [],
    };
    const result = assembleModelInput({
      staticSystemPrompt,
      history: [],
      contextWindowSize: 100000,
      tools: mockTools,
      todos: [{ content: "work", status: "in_progress", activeForm: "working" }],
      mode: "plan",
      workspaceDiagnosticsText: "<workspace_diagnostics>3 errors</workspace_diagnostics>",
      workspaceActivity: activity,
    });
    expect(result.meta.injectedDynamicSections).toContain("todo");
    expect(result.meta.injectedDynamicSections).toContain("plan-mode");
    expect(result.meta.injectedDynamicSections).toContain("workspace-diagnostics");
    expect(result.meta.injectedDynamicSections).toContain("workspace-activity");
  });
});
