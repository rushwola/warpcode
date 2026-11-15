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

const PROMPT = { plugin: "demo-plugin", hash: "a".repeat(64) };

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
    expect(prompts[0].hash).toHaveLength(64);
    expect(gate.pendingCount).toBe(3);

    prompts.forEach((p, i) => gate.respond(p.requestId, responses[i]));
    const settled = await Promise.all(pending);
    expect(settled).toEqual([...responses]);
    // 全部收口后 pending Map 无残留。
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
    const two = gate.request({ plugin: "other", hash: "b".repeat(64) });
    expect(gate.pendingCount).toBe(2);

    gate.dispose();
    await expect(Promise.all([one, two])).resolves.toEqual(["deny", "deny"]);
    expect(gate.pendingCount).toBe(0);

    // 定时器已清：时间再推进也没有第二次 settle（迟到路径本身幂等，这里验证不抛错即可）。
    await vi.advanceTimersByTimeAsync(5000);
    expect(gate.pendingCount).toBe(0);
  });
});
