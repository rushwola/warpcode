/**
 * createV2Runtime 端到端测试支架：构造"内置七插件但 llm 脏腑可换"的 thunk 目录。
 *
 * 难点：ServiceRegistry 规定同名脏腑异属主不能替换（直接抛错），所以测试不能挂
 * 第四个插件去抢注 llm。解法是包一个与真插件同名（"core-zang"）的壳：先跑真实
 * core-zang 的 setup 注册六个脏腑，再以同一属主身份重注 llm——内核的同属主替换
 * 语义会把真 llm 置 replacing 并退役（从未构造，retire 无副作用），快照从此读到假实现。
 * 其余脏腑、base 中脉、observability 观测件、turn-runner 全部走生产代码路径，
 * e2e 断言的是真装配——观测插件在测试人体里是真身，环形/时间线断言可直接打。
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
import { createToolMeridianPlugin } from "../../../src/v2/plugins/tool-meridian/index.js";
import { createReadFileToolPlugin } from "../../../src/v2/plugins/tools/read-file/index.js";
import { createBashToolPlugin } from "../../../src/v2/plugins/tools/bash/index.js";
import { createObservabilityPlugin } from "../../../src/v2/plugins/observability/index.js";
import { DEFAULT_ASSEMBLY_REFS } from "../../../src/v2/plugins/loader/index.js";
import type { PermissionRequester } from "../../../src/v2/plugins/loader/trust.js";
import type { PermissionResponse } from "../../../src/v2/contract/commands.js";
import type { ProjectionBus } from "../../../src/v2/contract/events.js";

/**
 * 全放行权限替身：工具脉 thunk 的缺省询问回路。
 * 纯文本 turn 根本不会发起 tool_confirm，这个替身只在工具场景且测试未显式注入
 * ScriptedPermission 时兜底——始终 allow-once（不记忆），语义最接近"每次都同意"。
 */
export const allowAllPermission: PermissionRequester = {
  async request(): Promise<PermissionResponse> {
    return "allow-once";
  },
};

export interface FakeBuiltinsOptions {
  root: string;
  /** 替换 llm 脏腑的工厂；能拿到 ServiceContext，故可读取 config 等其他脏腑。 */
  llmFactory: ServiceFactory<LlmZang>;
  /** 透传给真实 core-zang（config 轮询调小、auth 路径注入）。 */
  configPollIntervalMs?: number;
  authFilePath?: string;
  /**
   * 工具脉权限针使用的询问回路；缺省全放行。需要编排 deny/allow-always/超时的
   * 工具 e2e 场景传入 ScriptedPermission，与 createV2Runtime 的 permissionRequester
   * 用同一实例，才能同时断言 calls 留痕。
   */
  permission?: PermissionRequester;
}

/**
 * 构造与 DEFAULT_ASSEMBLY_REFS 严格对齐的 thunk 目录工厂（kernel/projection 由组合根
 * 回传），仅 core-zang 被包了一层同名壳用于 llm 换注。β2 起七件套：工具脉与两个
 * 参考工具走生产实现，observability 也是生产真身，工具脉的权限回路缺省接全放行替身，
 * 需要编排应答时由 options.permission 注入。
 */
export function makeFakeBuiltins(
  options: FakeBuiltinsOptions,
): (kernel: Kernel, projection: ProjectionBus) => Map<string, () => Promise<Plugin>> {
  // 工厂形态对齐 createV2Runtime 的 builtins 接缝：组合根把内部新建的 kernel/总线回传。
  return (kernel, projection) => {
    const thunks = new Map<string, () => Promise<Plugin>>();
    const permission = options.permission ?? allowAllPermission;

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

    // 工具脉走生产实现：kernel 与权限回路都由测试支架注入，三态决策与生产同一条代码路径。
    thunks.set("builtin:tool-meridian", async () =>
      createToolMeridianPlugin({ kernel, permission }),
    );
    // 两个参考工具是纯生产插件，无构造参数；挂 tool: 服务后即被工具脉注册表枚举。
    thunks.set("builtin:tool-read-file", async () => createReadFileToolPlugin());
    thunks.set("builtin:tool-bash", async () => createBashToolPlugin());

    // 观测件走生产真身：测试人体因此携带完整环形/时间线/日志能力。
    thunks.set("builtin:observability", async () =>
      createObservabilityPlugin({ kernel, projection, root: options.root }),
    );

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
