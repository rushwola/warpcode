/**
 * base 中脉测试支架：装配"投影宿主 + core-zang 的 sessions + base 中脉"，
 * llm 脏腑留给各测试注入假实现。段体单测与穴道测试共用这套最小人体。
 */
import { Kernel } from "../../../src/v2/kernel/index.js";
import type {
  AssemblyHandle,
  Plugin,
} from "../../../src/v2/kernel/index.js";
import type { ProjectionBus } from "../../../src/v2/contract/events.js";
import type { TurnQi } from "../../../src/v2/contract/qi.js";
import { createBasePlugin } from "../../../src/v2/plugins/base/index.js";
import type { LlmZang } from "../../../src/v2/plugins/core-zang/llm.js";
import { createSessionsZang } from "../../../src/v2/plugins/core-zang/sessions.js";
import type { SessionsZang } from "../../../src/v2/plugins/core-zang/sessions.js";
import { construct, makeKernelHarness } from "./kernel-harness.js";

export interface MadeQi {
  qi: TurnQi;
  handle: AssemblyHandle;
  ac: AbortController;
}

export interface BaseHarness {
  kernel: Kernel;
  projection: ProjectionBus;
  sessions: SessionsZang;
  /** 注入假 llm 脏腑并返回其插件（卸载即撤销注册）。 */
  mountLlm(zang: LlmZang): Promise<Plugin>;
  /** 再挂一个测试插件（扎针/换段体用），cleanup 时统一逆序卸载。 */
  mountExtra(plugin: Plugin): Promise<void>;
  /**
   * 预热本 turn 依赖的脏腑并造绑定当前装配快照的 TurnQi。
   * preheat 是硬性前置（C3）：locator 同步读取只返回已构造实例，
   * 真实 turnRunner 在每个 turn 开头也是同样的 preheat → runMeridian 序列。
   * userText 缺省即不写字段（测 ru 防御）。
   */
  makeQi(userText?: string, ac?: AbortController): Promise<MadeQi>;
  cleanup(): Promise<void>;
}

export async function makeBaseHarness(): Promise<BaseHarness> {
  const { kernel, projection, host } = await makeKernelHarness();
  const sessions = construct(createSessionsZang());
  // unmount 按插件对象身份查表，所有挂载引用都留存在这里供 cleanup 逆序卸载。
  const mounted: Plugin[] = [];

  const services = kernel.createPlugin("test-base-services", (ctx) => {
    // 直接给已构造实例：工厂闭包常量返回，locator 读到的就是同一个 sessions。
    ctx.service("sessions", () => sessions);
  });
  await kernel.mount(services);
  mounted.push(services);

  // 留存同一引用：createBasePlugin() 每次产出新对象，临时对象无法用于 unmount。
  const base = createBasePlugin();
  await kernel.mount(base);
  mounted.push(base);

  return {
    kernel,
    projection,
    sessions,
    async mountLlm(zang) {
      const plugin = kernel.createPlugin("test-fake-llm", (ctx) => {
        ctx.service("llm", () => zang);
      });
      await kernel.mount(plugin);
      mounted.push(plugin);
      return plugin;
    },
    async mountExtra(plugin) {
      await kernel.mount(plugin);
      mounted.push(plugin);
    },
    async makeQi(userText, acOverride) {
      // 与 turnRunner 同构的预热序：投影总线、消息桶、模型脏腑先构造再跑经络。
      await kernel.preheat("projection", "sessions", "llm");
      const ac = acOverride ?? new AbortController();
      const handle = kernel.snapshot();
      const qi: TurnQi = {
        messages: [],
        turn: {
          id: `turn-test-${Math.random().toString(36).slice(2, 8)}`,
          state: "running",
          abort: ac.signal,
        },
        step: { index: 0 },
        zang: handle.zang,
        ...(userText !== undefined ? { userText } : {}),
        results: [],
      };
      return { qi, handle, ac };
    },
    async cleanup() {
      // 逆序卸载，保证针/段体先于经络定义撤销；投影宿主最后卸。
      for (const plugin of [...mounted].reverse()) {
        await kernel.unmount(plugin).catch(() => {});
      }
      await kernel.unmount(host).catch(() => {});
    },
  };
}
