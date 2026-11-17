/**
 * web server 端到端集成（β2 M2a）。
 *
 * 与 ws-hub/http-routes 分层测试的分工：这里不替任何部件，走完整
 * createV2Runtime → createWebServer → 全局 fetch/WebSocket 的生产装配，
 * 锁三件只有全链路才成立的事：
 * 1. HTTP 指令与 WS 事件在同一进程里闭环（202 先发、turn 事件后到）；
 * 2. 单 turn 互斥经真实 RuntimeBusyError 映成 409（GATE 门闸制造在飞 turn）；
 * 3. 端口占用报友好错误、--port 0 临时端口与句柄清理不留悬挂。
 */
import { describe, expect, it } from "vitest";
import type { ServiceFactory } from "../../../../src/v2/kernel/index.js";
import type { LlmZang } from "../../../../src/v2/plugins/core-zang/llm.js";
import { createWebServer } from "../../../../src/entrypoints/web/server/index.js";
import {
  openCollector,
  postCommand,
  startWebHarness,
} from "../support/web-harness.js";
import { waitFor } from "../../../v2/support/runtime-harness.js";
import { createFakeLlm, GATE, textScript } from "../../../v2/support/fake-llm.js";
import type { LlmMessage, LlmUsage } from "../../../../src/llm/provider.js";

const USAGE: LlmUsage = { inputTokens: 3, outputTokens: 5, totalTokens: 8 };

/** GATE 门闸假 llm：流走到门闸挂起，用于制造"在飞 turn"撞互斥。 */
function gatedLlmFactory(): { factory: ServiceFactory<LlmZang>; resolveGate: () => void } {
  const message: LlmMessage = {
    id: "msg-gate",
    role: "assistant",
    content: [{ type: "text", text: "完成" }],
  };
  const fake = createFakeLlm([
    { type: "text_delta", text: "生成中" },
    GATE,
    ...textScript({ textChunks: ["完成"], message, usage: USAGE }),
  ]);
  return { factory: () => fake.zang, resolveGate: () => fake.resolveGate() };
}

describe("v2 web server 全链路集成", () => {
  it("--port 0 拿到系统端口，URL 为 IPv4 loopback 形态", async () => {
    const harness = await startWebHarness();
    try {
      expect(harness.port).toBeGreaterThan(0);
      expect(harness.baseUrl).toBe(`http://127.0.0.1:${harness.port}`);
      const health = await fetch(`${harness.baseUrl}/health`);
      expect(health.status).toBe(200);
    } finally {
      await harness.cleanup();
    }
  });

  it("HTTP 投递指令回 202，turn 生命周期事件经 WS 按序到达", async () => {
    const harness = await startWebHarness();
    try {
      const collector = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      const response = await postCommand(harness.baseUrl, {
        kind: "sendUserMessage",
        text: "跑一遍完整回路",
      });
      // 202 只表示投递：应答时 turn 尚未跑完，结果统一从 WS 下行。
      expect(response.status).toBe(202);

      await collector.waitUntil((f) => f.some((frame) => frame.event === "turnComplete"), {
        label: "turnComplete 到达",
      });
      const names = collector.frames.map((f) => f.event);
      expect(names[0]).toBe("_hello");
      expect(names).toContain("turnStarted");
      expect(names).toContain("textDelta");
      expect(names).toContain("usage");
      expect(names).toContain("turnComplete");
      // 生命周期顺序不可颠倒。
      expect(names.indexOf("turnStarted")).toBeLessThan(names.indexOf("turnComplete"));

      const started = collector.frames.find((f) => f.event === "turnStarted");
      const completed = collector.frames.find((f) => f.event === "turnComplete");
      expect(started?.payload).toEqual({ turnId: "turn-1" });
      // turnComplete 契约带 reason；正常收尾为 normal（abort/error 各有专属终态事件）。
      expect(completed?.payload).toEqual({ turnId: "turn-1", reason: "normal" });
      collector.close();
    } finally {
      await harness.cleanup();
    }
  });

  it("turn 在飞时第二条指令撞 409 RuntimeBusyError，门闸释放后 turn 正常收尾", async () => {
    const gated = gatedLlmFactory();
    const harness = await startWebHarness({ llmFactory: gated.factory });
    try {
      const collector = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);

      // 第一条 turn 打到 GATE 挂起，不 await 完成。
      const firstTurn = postCommand(harness.baseUrl, {
        kind: "sendUserMessage",
        text: "在飞的 turn",
      });
      await waitFor(
        () => collector.frames.some((f) => f.event === "textDelta"),
        { label: "假 llm 流已启动并挂在 GATE" },
      );

      // 互斥拒绝经真实 turn-runner 抛出、按 .name 映成 409。
      const busy = await postCommand(harness.baseUrl, {
        kind: "sendUserMessage",
        text: "撞车的 turn",
      });
      expect(busy.status).toBe(409);
      const body = (await busy.json()) as { error: { name: string; message: string } };
      expect(body.error.name).toBe("RuntimeBusyError");

      // 释放门闸：第一条 turn 跑完，互斥位复位。
      gated.resolveGate();
      await firstTurn;
      await collector.waitUntil((f) => f.some((frame) => frame.event === "turnComplete"), {
        label: "第一条 turn 收尾",
      });
      expect(collector.frames.filter((f) => f.event === "turnStarted")).toHaveLength(1);
      collector.close();
    } finally {
      await harness.cleanup();
    }
  });

  it("查询类指令的 HTTP 应答只有 202，回程从 WS 的 debugResult 下来", async () => {
    const harness = await startWebHarness();
    try {
      const collector = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      const response = await postCommand(harness.baseUrl, {
        kind: "debugQuery",
        requestId: "q-web-1",
        query: "turnState",
      });
      expect(response.status).toBe(202);
      expect((await response.text()).length).toBe(0);

      await collector.waitUntil(
        (f) =>
          f.some(
            (frame) =>
              frame.event === "debugResult" &&
              (frame.payload as { requestId?: string }).requestId === "q-web-1",
          ),
        { label: "debugResult 按 requestId 配对到达" },
      );
      const result = collector.frames.find(
        (f) =>
          f.event === "debugResult" &&
          (f.payload as { requestId?: string }).requestId === "q-web-1",
      );
      expect((result?.payload as { data: { available: boolean } }).data.available).toBe(true);
      collector.close();
    } finally {
      await harness.cleanup();
    }
  });

  it("端口占用：EADDRINUSE 转成带 --port 提示的友好错误，runtime 不泄漏", async () => {
    const harness = await startWebHarness();
    try {
      await expect(
        createWebServer({
          runtime: harness.runtime,
          port: harness.port,
          workspace: harness.tmp.dir,
        }),
      ).rejects.toThrow(/端口 .* 已被占用/);
      // 提示必须给出逃生路径。
      await expect(
        createWebServer({
          runtime: harness.runtime,
          port: harness.port,
          workspace: harness.tmp.dir,
        }),
      ).rejects.toThrow(/--port/);
      // 占用失败没有留下僵尸连接。
      expect(harness.server.connectionCount()).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });
});
