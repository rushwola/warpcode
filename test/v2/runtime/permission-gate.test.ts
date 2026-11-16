/**
 * PermissionGate 单测：三分支应答、requestId 配对、5 分钟超时 deny、
 * AbortSignal 联动、迟到应答忽略、pending Map 无泄漏、dispose 全收口。
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { TypedEventBus } from "../../../src/v2/kernel/index.js";
import type {
  ProjectionBus,
  ProjectionEvents,
} from "../../../src/v2/contract/events.js";
import type { PermissionRequestedPayload } from "../../../src/v2/contract/events.js";
import {
  DEFAULT_PERMISSION_TIMEOUT_MS,
  PermissionGate,
} from "../../../src/v2/runtime/permission-gate.js";

function makeGate(timeoutMs = 60_000): {
  bus: ProjectionBus;
  gate: PermissionGate;
  prompts: PermissionRequestedPayload[];
} {
  const bus = new TypedEventBus<ProjectionEvents>();
  const prompts: PermissionRequestedPayload[] = [];
  bus.subscribe("permissionRequested", (payload) => prompts.push(payload));
  return { bus, gate: new PermissionGate(bus, timeoutMs), prompts };
}

const PROMPT = {
  kind: "plugin_trust" as const,
  plugin: "demo-plugin",
  hash: "a".repeat(64),
};

/** α3 工具确认询问样例：risk 只可能是需要问人的两级。 */
const TOOL_PROMPT = {
  kind: "tool_confirm" as const,
  tool: "bash",
  risk: "workspace_write" as const,
  title: "工具 bash 请求授权（工作区写入）",
  detail: '{"command":"rm -rf build"}',
};

describe("v2 PermissionGate 权限回路", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("默认超时常量为 5 分钟（v1 无超时，这是 v2 净新增兜底）", () => {
    expect(DEFAULT_PERMISSION_TIMEOUT_MS).toBe(5 * 60_000);
  });

  it("三分支：allow-always / allow-once / deny 原样收口，投影载荷带配对 id", async () => {
    const { gate, prompts } = makeGate();
    const responses = ["allow-always", "allow-once", "deny"] as const;
    const pending = responses.map(() => gate.request(PROMPT));

    expect(prompts).toHaveLength(3);
    expect(prompts.map((p) => p.requestId)).toEqual(["perm-1", "perm-2", "perm-3"]);
    expect(prompts[0]).toMatchObject({ kind: "plugin_trust", plugin: "demo-plugin" });
    // α3 起 PermissionRequestedPayload 是判别联合：访问 plugin_trust 成员独有的
    // hash 字段前必须先按 kind 收窄（toMatchObject 只是运行时断言，不产生类型守卫）。
    if (prompts[0].kind !== "plugin_trust") {
      throw new Error("首个权限询问应为 plugin_trust 载荷");
    }
    expect(prompts[0].hash).toHaveLength(64);
    expect(gate.pendingCount).toBe(3);

    prompts.forEach((p, i) => gate.respond(p.requestId, responses[i]));
    const settled = await Promise.all(pending);
    expect(settled).toEqual([...responses]);
    // 全部收口后 pending Map 无残留。
    expect(gate.pendingCount).toBe(0);
  });

  it("tool_confirm 询问：按 prompt.kind 投影工具确认载荷，应答回路与插件信任同构", async () => {
    const { gate, prompts } = makeGate();
    const pending = gate.request(TOOL_PROMPT);

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toEqual({
      requestId: "perm-1",
      kind: "tool_confirm",
      tool: "bash",
      risk: "workspace_write",
      title: TOOL_PROMPT.title,
      detail: TOOL_PROMPT.detail,
    });
    expect(gate.pendingCount).toBe(1);

    // 同一个 respond/respondPermission 回路，工具确认不引入新指令或新应答类型。
    gate.respond(prompts[0].requestId, "allow-always");
    expect(await pending).toBe("allow-always");
    expect(gate.pendingCount).toBe(0);
  });

  it("两类询问交错：requestId 全局单调且各自配对，不串号", async () => {
    const { gate, prompts } = makeGate();
    const p1 = gate.request(PROMPT);
    const p2 = gate.request({ ...TOOL_PROMPT, risk: "network_or_external" as const });
    const p3 = gate.request(TOOL_PROMPT);

    expect(prompts.map((p) => p.requestId)).toEqual(["perm-1", "perm-2", "perm-3"]);
    expect(prompts.map((p) => p.kind)).toEqual([
      "plugin_trust",
      "tool_confirm",
      "tool_confirm",
    ]);

    // 逆序应答，验证 resolver 按 id 配对而非按入队顺序。
    gate.respond("perm-3", "deny");
    gate.respond("perm-2", "allow-once");
    gate.respond("perm-1", "allow-always");
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
      "allow-always",
      "allow-once",
      "deny",
    ]);
    expect(gate.pendingCount).toBe(0);
  });

  it("未知 id 与迟到应答静默忽略，不影响已收口的等待方", async () => {
    const { gate, prompts } = makeGate();
    const result = gate.request(PROMPT);
    const id = prompts[0].requestId;

    // 未知 id 不抛错（UI 重试/重复点击是常态，吵闹没有收益）。
    expect(() => gate.respond("perm-unknown", "deny")).not.toThrow();
    gate.respond(id, "allow-once");
    expect(await result).toBe("allow-once");

    // 收口后同 id 的迟到应答被幂等 settle 吞掉，不产生异常。
    expect(() => gate.respond(id, "deny")).not.toThrow();
    expect(gate.pendingCount).toBe(0);
  });

  it("respondCommand 便利重载按判别联合成员透传", async () => {
    const { gate, prompts } = makeGate();
    const result = gate.request(PROMPT);
    gate.respondCommand({
      kind: "respondPermission",
      requestId: prompts[0].requestId,
      response: "allow-always",
    });
    expect(await result).toBe("allow-always");
  });

  it("超时：定时器到点按 deny 自动收口，Map 清空", async () => {
    vi.useFakeTimers();
    const { gate } = makeGate(1000);
    const result = gate.request(PROMPT);
    expect(gate.pendingCount).toBe(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(gate.pendingCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe("deny");
    expect(gate.pendingCount).toBe(0);

    // 超时后的人工应答是迟到应答，静默忽略即可。
    expect(() => gate.respond("perm-1", "allow-always")).not.toThrow();
  });

  it("AbortSignal：信号 abort 时按 deny 收口且监听被移除（无句柄泄漏）", async () => {
    const { gate } = makeGate();
    const ac = new AbortController();
    const result = gate.request(PROMPT, ac.signal);

    ac.abort();
    expect(await result).toBe("deny");
    expect(gate.pendingCount).toBe(0);

    // 监听应在收口时移除：再 abort 一次不抛错、不产生新收口。
    expect(() => ac.abort()).not.toThrow();
  });

  it("已 abort 的 signal 进入 request：下一个微任务即 deny", async () => {
    const { gate } = makeGate();
    const ac = new AbortController();
    ac.abort();
    await expect(gate.request(PROMPT, ac.signal)).resolves.toBe("deny");
    expect(gate.pendingCount).toBe(0);
  });

  it("dispose：全部挂起询问按 deny 收口并清定时器，之后无存活询问", async () => {
    vi.useFakeTimers();
    const { gate } = makeGate(1000);
    const one = gate.request(PROMPT);
    const two = gate.request({
      kind: "plugin_trust",
      plugin: "other",
      hash: "b".repeat(64),
    });
    expect(gate.pendingCount).toBe(2);

    gate.dispose();
    await expect(Promise.all([one, two])).resolves.toEqual(["deny", "deny"]);
    expect(gate.pendingCount).toBe(0);

    // 定时器已清：时间再推进也没有第二次 settle（迟到路径本身幂等，这里验证不抛错即可）。
    await vi.advanceTimersByTimeAsync(5000);
    expect(gate.pendingCount).toBe(0);
  });
});
