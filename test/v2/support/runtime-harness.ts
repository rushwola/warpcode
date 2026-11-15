/**
 * createV2Runtime 端到端测试支架：构造"内置三插件但 llm 脏腑可换"的 thunk 目录。
 *
 * 难点：ServiceRegistry 规定同名脏腑异属主不能替换（直接抛错），所以测试不能挂
 * 第四个插件去抢注 llm。解法是包一个与真插件同名（"core-zang"）的壳：先跑真实
 * core-zang 的 setup 注册六个脏腑，再以同一属主身份重注 llm——内核的同属主替换
 * 语义会把真 llm 置 replacing 并退役（从未构造，retire 无副作用），快照从此读到假实现。
 * 其余五个脏腑、base 中脉、turn-runner 全部走生产代码路径，e2e 断言的是真装配。
 */
import type {
  Kernel,
  Plugin,
  ServiceFactory,
} from "../../../src/v2/kernel/index.js";
import { createBasePlugin } from "../../../src/v2/plugins/base/index.js";
import { createCoreZangPlugin } from "../../../src/v2/plugins/core-zang/index.js";
import type { LlmZang } from "../../../src/v2/plugins/core-zang/llm.js";
import { createTurnRunnerPlugin } from "../../../src/v2/plugins/turn-runner/index.js";
import { DEFAULT_ASSEMBLY_REFS } from "../../../src/v2/plugins/loader/index.js";

export interface FakeBuiltinsOptions {
  root: string;
  /** 替换 llm 脏腑的工厂；能拿到 ServiceContext，故可读取 config 等其他脏腑。 */
  llmFactory: ServiceFactory<LlmZang>;
  /** 透传给真实 core-zang（config 轮询调小、auth 路径注入）。 */
  configPollIntervalMs?: number;
  authFilePath?: string;
}

/**
 * 构造与 DEFAULT_ASSEMBLY_REFS 严格对齐的 thunk 目录工厂（kernel 由组合根回传），
 * 仅 core-zang 被包了一层同名壳用于 llm 换注。
 */
export function makeFakeBuiltins(
  options: FakeBuiltinsOptions,
): (kernel: Kernel) => Map<string, () => Promise<Plugin>> {
  // 工厂形态对齐 createV2Runtime 的 builtins 接缝：组合根把内部新建的 kernel 回传。
  return (kernel) => {
    const thunks = new Map<string, () => Promise<Plugin>>();

    thunks.set("builtin:core-zang", async () => {
      const real = createCoreZangPlugin({
        root: options.root,
        ...(options.authFilePath !== undefined ? { authFilePath: options.authFilePath } : {}),
        ...(options.configPollIntervalMs !== undefined
          ? { configPollIntervalMs: options.configPollIntervalMs }
          : {}),
      });
      return {
        // 名字必须与真插件一致：llm 的属主替换按插件名判同属主。
        name: "core-zang",
        setup(ctx) {
          real.setup(ctx);
          // 同属主重注：真 llm record 进 replacing 并自行退役，本工厂产出成为活表版本。
          // inject 必须与真 llm 同构：工厂内同步读 config，靠注册表按 inject 先构造依赖，
          // 否则 locator 同步读取未构造实例会直接抛 ServiceNotFound 族错误（C3）。
          ctx.service("llm", options.llmFactory, { inject: ["config"] });
        },
      };
    });

    thunks.set("builtin:base", async () => createBasePlugin());
    thunks.set("builtin:turn-runner", async () =>
      createTurnRunnerPlugin({ kernel }),
    );

    // 与生产 default-assembly 同款防御：键漂移时测试启动即 loud fail。
    for (const ref of DEFAULT_ASSEMBLY_REFS) {
      if (!thunks.has(ref)) throw new Error(`测试内置目录缺件：${ref}`);
    }
    return thunks;
  };
}

/**
 * 有界等待谓词成立。e2e 里轮询/config 热更/流启动都是异步进展，
 * 固定 sleep 既慢又脆，统一用轮询 + 超时报错（错误带 label 便于定位）。
 */
export async function waitFor(
  predicate: () => boolean,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 2000;
  const intervalMs = opts.intervalMs ?? 5;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitFor 超时：${opts.label ?? "谓词始终未成立"}`);
}

/** 订阅一组投影事件并按到达顺序留痕（payload 以 unknown 收，通用处理器可赋值）。 */
export function collectProjection(
  carrier: { on: (event: string, handler: (payload: unknown) => void) => () => void },
  names: readonly string[],
): Array<{ event: string; payload: unknown }> {
  const events: Array<{ event: string; payload: unknown }> = [];
  for (const name of names) {
    carrier.on(name, (payload: unknown) => events.push({ event: name, payload }));
  }
  return events;
}
