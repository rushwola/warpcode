/**
 * α2 内核唯一增量 listMounted：只读装配查询面。
 * 验证 mount 顺序、effect 快照、unmount 回收、返回值不可写回内核。
 */
import { describe, expect, it } from "vitest";
import { Kernel } from "../../../src/v2/kernel/kernel.js";
import type { MountedInfo, Plugin } from "../../../src/v2/kernel/types.js";

describe("v2 Kernel listMounted 装配查询", () => {
  it("空内核返回空数组", () => {
    const kernel = new Kernel();
    expect(kernel.listMounted()).toEqual([]);
  });

  it("按 mount 顺序返回插件名与 effect 标签快照", async () => {
    const kernel = new Kernel();
    const first: Plugin = kernel.createPlugin("first", (ctx) => {
      ctx.defineMeridian("m1", ["s1"]);
      ctx.segment("m1", "s1", () => {});
    });
    const second: Plugin = kernel.createPlugin("second", (ctx) => {
      ctx.on("m1", "before:meridian", { kind: "observe" }, (_qi, next) => next());
    });

    await kernel.mount(first);
    await kernel.mount(second);

    const mounted = kernel.listMounted();
    expect(mounted.map((info) => info.name)).toEqual(["first", "second"]);
    // effect 标签来自 createContext 的注册动词命名，可直接看到装了哪些资源。
    expect(mounted[0].effects.some((effect) => effect.label === "defineMeridian(m1)")).toBe(true);
    expect(mounted[0].effects.some((effect) => effect.label === "segment(m1.s1)")).toBe(true);
    expect(mounted[1].effects.some((effect) => effect.label?.startsWith("on(m1.before:meridian)"))).toBe(true);
    // 所有 effect 都已同步回填 disposer。
    expect(mounted.every((info) => info.effects.every((effect) => effect.settled))).toBe(true);
  });

  it("unmount 后该插件从查询结果消失", async () => {
    const kernel = new Kernel();
    const plugin = kernel.createPlugin("temp", (ctx) => {
      ctx.defineMeridian("m", ["s"]);
    });
    await kernel.mount(plugin);
    expect(kernel.listMounted()).toHaveLength(1);

    await kernel.unmount(plugin);
    expect(kernel.listMounted()).toEqual([]);
  });

  it("返回的是新数组且 mutate 写不回内核状态", async () => {
    const kernel = new Kernel();
    // 注册一条经络让该插件确实持有 effect，才能验证 effects 数组的拷贝隔离。
    const plugin = kernel.createPlugin("solo", (ctx) => {
      ctx.defineMeridian("m", ["s"]);
    });
    await kernel.mount(plugin);

    const first = kernel.listMounted();
    // 外部 push/改字段不影响内核，下一次查询仍是干净的一份。
    // 运行时返回的是普通数组，这里刻意绕过 readonly 类型来验证内核侧的拷贝隔离。
    const mutable = first as MountedInfo[];
    mutable.push({ name: "fake", effects: [] });
    mutable[0].name = "mutated";
    mutable[0].effects.length = 0;

    const second = kernel.listMounted();
    expect(second).toHaveLength(1);
    expect(second[0].name).toBe("solo");
    expect(second[0].effects.length).toBeGreaterThan(0);
  });

  it("只暴露 name 与 effects，不泄漏 Plugin 对象本身", async () => {
    const kernel = new Kernel();
    const plugin = kernel.createPlugin("guarded", () => {});
    await kernel.mount(plugin);

    const info = kernel.listMounted()[0];
    expect(Object.keys(info).sort()).toEqual(["effects", "name"]);
    expect(info).not.toBe(plugin);
    expect(typeof (info as unknown as Record<string, unknown>).setup).toBe("undefined");
  });
});
