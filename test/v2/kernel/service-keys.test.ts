/**
 * α3 M1：serviceKeys 枚举面测试（α3 唯一的内核增量）。
 *
 * 四个断言对应工具注册表脏腑的四条机制依赖：
 * 1. 注册即可枚举，且枚举不触发懒构造（工具发现不能意外实例化全部工具）；
 * 2. 同名同属主替换走活表覆写，key 不重复（热重载工具插件后枚举仍是一条）；
 * 3. unmount 后 key 消失，退役中的 tombstone 不泄露进枚举结果；
 * 4. 返回数组是一次性拷贝，调用方 mutate 伤不到内核活表。
 */
import { describe, expect, it, vi } from "vitest";
import { Kernel } from "../../../src/v2/kernel/kernel.js";
import { ServiceRegistry } from "../../../src/v2/kernel/service-registry.js";
import type { KernelLogger } from "../../../src/v2/kernel/types.js";

const silentLogger: KernelLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

describe("v2 Kernel.serviceKeys 脏腑枚举", () => {
  it("注册即可见：未构造实例的脏腑也能枚举，枚举本身不触发 factory", async () => {
    const kernel = new Kernel();
    // vi.fn 便于证明"枚举只看注册名空间、不构造实例"这条不变量。
    const factory = vi.fn(() => ({ tag: "svc" }));
    await kernel.mount(
      kernel.createPlugin("p1", (ctx) => {
        ctx.service("svc", factory);
      }),
    );

    expect(kernel.serviceKeys()).toEqual(["svc"]);
    expect(factory).not.toHaveBeenCalled();
  });

  it("同名同属主替换不产生重复 key：活表始终一条，旧 record 进 tombstone 不可见", () => {
    const registry = new ServiceRegistry({ emit: vi.fn(), logger: silentLogger });
    registry.register("svc", () => ({ v: 1 }), undefined, "p1");
    // 第二次同属主同名注册 = 替换（registry 内部把旧 record 推入退役流程）。
    registry.register("svc", () => ({ v: 2 }), undefined, "p1");

    const keys = registry.keys();
    expect(keys).toEqual(["svc"]);
    expect(keys).toHaveLength(1);
  });

  it("unmount 后 key 消失：tombstone 不泄露，重新枚举看不到已卸载插件的脏腑", async () => {
    const kernel = new Kernel();
    const plugin = kernel.createPlugin("p1", (ctx) => {
      ctx.service("svc", () => ({ tag: "svc" }));
    });
    await kernel.mount(plugin);
    expect(kernel.serviceKeys()).toContain("svc");

    await kernel.unmount(plugin);
    expect(kernel.serviceKeys()).not.toContain("svc");
    expect(kernel.serviceKeys()).toEqual([]);
  });

  it("返回数组是防御拷贝：sort/push/splice 不写回内核，下一次枚举仍是活表原样", async () => {
    const kernel = new Kernel();
    await kernel.mount(
      kernel.createPlugin("p1", (ctx) => {
        ctx.service("alpha", () => ({}));
        ctx.service("beta", () => ({}));
      }),
    );

    const first = kernel.serviceKeys();
    // 调用方对拿到的数组做各种破坏性操作。
    first.push("injected");
    first.sort(() => -1);
    first.splice(0, first.length);

    const second = kernel.serviceKeys();
    expect(second).toHaveLength(2);
    expect(second).toEqual(expect.arrayContaining(["alpha", "beta"]));
    expect(second).not.toContain("injected");
  });
});
