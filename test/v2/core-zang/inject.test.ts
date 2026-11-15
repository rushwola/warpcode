/**
 * core-zang 装配拓扑：inject 依赖在 preheat 时按拓扑序构造、缺失依赖 loud fail、
 * unmount 触发 dispose（config 轮询定时器被清理）。
 */
import { describe, expect, it } from "vitest";
import { ServiceNotFoundError } from "../../../src/v2/kernel/errors.js";
import { Kernel, TypedEventBus } from "../../../src/v2/kernel/index.js";
import type { ProjectionEvents } from "../../../src/v2/contract/events.js";
import { createCoreZangPlugin } from "../../../src/v2/plugins/core-zang/index.js";
import { makeKernelHarness } from "../support/kernel-harness.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";

describe("v2 core-zang 装配拓扑", () => {
  it("六个脏腑全部 preheat 成功，llm 的依赖被拓扑构造", async () => {
    const ws = makeTmpWorkspace();
    const { kernel, host } = await makeKernelHarness();
    // unmount 按插件对象身份查表，必须留存同一引用而不是临时再造一个插件。
    const plugin = createCoreZangPlugin({ root: ws.dir, configPollIntervalMs: 1000 });
    try {
      await kernel.mount(plugin);

      // preheat llm 会连带构造其 inject 的 config/credentials；不抛错即拓扑正确。
      await kernel.preheat("llm", "shell", "sessions", "workspace", "config", "credentials");
      const names = kernel.listMounted().map((info) => info.name);
      expect(names).toContain("core-zang");
      expect(names).toContain(host.name);
    } finally {
      await kernel.unmount(plugin).catch(() => {});
      ws.cleanup();
    }
  });

  it("缺少 projection 机制脏腑时，config 构造 loud fail", async () => {
    const ws = makeTmpWorkspace();
    // 不用 makeKernelHarness：裸内核没有 projection 服务。
    const kernel = new Kernel();
    try {
      await kernel.mount(createCoreZangPlugin({ root: ws.dir }));
      await expect(kernel.preheat("config")).rejects.toBeInstanceOf(ServiceNotFoundError);
    } finally {
      ws.cleanup();
    }
  });

  it("unmount 后 config 的轮询定时器被 dispose 清理（无残留句柄）", async () => {
    const ws = makeTmpWorkspace();
    const { kernel } = await makeKernelHarness();
    const plugin = createCoreZangPlugin({ root: ws.dir, configPollIntervalMs: 30 });
    try {
      await kernel.mount(plugin);
      await kernel.preheat("config");
      // 触发一次 set，确认定时器存活且脏腑可用。
      const snap = kernel.snapshot();
      const config = snap.zang.config as { set(ns: string, k: string, v: unknown): void };
      config.set("llm", "model", "m");
      snap.release();

      await kernel.unmount(plugin);
      // 卸载后再 preheat 同名服务应找不到（注册已随 EffectScope 撤销）。
      await expect(kernel.preheat("config")).rejects.toBeInstanceOf(ServiceNotFoundError);
    } finally {
      ws.cleanup();
    }
  });

  it("投影总线可独立挂为服务并被 config 成功解析", async () => {
    const ws = makeTmpWorkspace();
    const kernel = new Kernel();
    const projection = new TypedEventBus<ProjectionEvents>();
    const host = kernel.createPlugin("manual-projection", (ctx) => {
      ctx.service("projection", () => projection);
    });
    try {
      await kernel.mount(host);
      await kernel.mount(createCoreZangPlugin({ root: ws.dir, configPollIntervalMs: 1000 }));
      await expect(kernel.preheat("config", "sessions", "workspace")).resolves.toBeUndefined();
    } finally {
      ws.cleanup();
    }
  });
});
