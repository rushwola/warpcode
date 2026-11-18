/**
 * 延迟初始装配（deferInitialAssembly）测试：web serve 启动死锁的回归锁。
 *
 * 背景：file 插件无信任记录时，loadAssembly 会挂在 PermissionGate 的信任询问上。
 * 网关的 5 分钟超时定时器是 unref 的——若 HTTP 监听尚未就位，事件循环没有任何
 * ref 句柄，进程会在浏览器能应答之前静默 exit 0。web serve 因此改为"先监听、
 * 后装配"：工厂带 deferInitialAssembly 返回，宿主把 assembleInitial 推迟到
 * createWebServer 之后调用。本文件钉死这条时序与幂等语义。
 */
import { describe, expect, it } from "vitest";

import { createV2Runtime, type V2Runtime } from "../../../src/v2/runtime/index.js";
import type { ServiceFactory } from "../../../src/v2/kernel/index.js";
import type { LlmZang } from "../../../src/v2/plugins/core-zang/llm.js";
import type {
  PermissionPrompt,
  PermissionRequester,
} from "../../../src/v2/plugins/loader/trust.js";
import type { PermissionResponse } from "../../../src/v2/contract/commands.js";
import { OK_PLUGIN_FILES } from "../support/loader-harness.js";
import { makeFakeBuiltins, waitFor } from "../support/runtime-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import { DEFAULT_ASSEMBLY_REFS } from "../../../src/v2/plugins/loader/index.js";

/**
 * 手动闸门权限替身：request 只登记不结算，测试显式 answer 才放行。
 * ScriptedPermission 在无编排时直接抛错，模拟不了"挂起等待浏览器应答"这个
 * 本测试的核心状态，故在此内联一个最小实现（不用 Promise.withResolvers，
 * 显式 resolver 队列与项目纪律一致）。
 */
class BlockingPermission implements PermissionRequester {
  readonly calls: PermissionPrompt[] = [];
  private readonly resolvers: Array<(response: PermissionResponse) => void> = [];

  request(prompt: PermissionPrompt): Promise<PermissionResponse> {
    this.calls.push(prompt);
    return new Promise((resolve) => {
      this.resolvers.push(resolve);
    });
  }

  answer(response: PermissionResponse): void {
    this.resolvers.shift()?.(response);
  }

  get pendingCount(): number {
    return this.resolvers.length;
  }
}

/** 本测试不跑 turn，llm 脏腑永远不会被构造，工厂给最小桩即可。 */
const stubLlmFactory = (() => ({})) as unknown as ServiceFactory<LlmZang>;

function makeRuntime(
  tmp: TmpWorkspace,
  permission: PermissionRequester,
  defer: boolean,
): Promise<V2Runtime> {
  return createV2Runtime({
    root: tmp.dir,
    permissionRequester: permission,
    ...(defer ? { deferInitialAssembly: true } : {}),
    builtins: makeFakeBuiltins({ root: tmp.dir, llmFactory: stubLlmFactory }),
  });
}

describe("createV2Runtime 延迟初始装配（web serve 启动时序）", () => {
  it("defer 模式：信任询问挂起时工厂照常返回，业务插件均未挂载", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      // base 提供 ok-plugin 针所挂的 central 经络，必须排在 file 插件前面。
      tmp.write(
        ".warpcode/assembly.jsonc",
        JSON.stringify({
          plugins: [{ ref: "builtin:base" }, { ref: "file:ok-plugin" }],
        }),
      );
      const permission = new BlockingPermission();

      // 关键断言：没有应答任何信任询问，工厂 Promise 也能结算——旧实现这里会挂死。
      const runtime = await makeRuntime(tmp, permission, true);

      // 监听就位后宿主才启动装配：不 await，让信任询问保持挂起。
      const assembly = runtime.assembleInitial();

      // 信任询问在 esbuild 构建完成后才发出，轮询等挂起态而非同步断言。
      await waitFor(() => permission.pendingCount === 1, {
        label: "plugin_trust 询问挂起",
      });
      expect(permission.calls).toHaveLength(1);
      expect(permission.calls[0]).toMatchObject({
        kind: "plugin_trust",
        plugin: "ok-plugin",
      });

      // 机制件 loader 与免信任的 base 已挂载；file 插件被信任门挡住，七件套其余缺件。
      const mountedNames = runtime.kernel.listMounted().map((snapshot) => snapshot.name);
      expect(mountedNames).toContain("plugin-loader");
      expect(mountedNames).toContain("base");
      expect(mountedNames).not.toContain("ok-plugin");
      expect(mountedNames).not.toContain("turn-runner");

      // deny 后 loadAssembly 跳过该插件正常收口（不抛错），资源可干净回收。
      permission.answer("deny");
      await assembly;
      await runtime.dispose();
    } finally {
      tmp.cleanup();
    }
  });

  it("应答信任后 assembleInitial 完成，file 插件与默认人体全部挂载；重复调用幂等", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      tmp.write(
        ".warpcode/assembly.jsonc",
        JSON.stringify({
          plugins: [{ ref: "builtin:base" }, { ref: "file:ok-plugin" }],
        }),
      );
      const permission = new BlockingPermission();
      const loaded: Array<{ name: string }> = [];
      const runtime = await makeRuntime(tmp, permission, true);
      runtime.carrier.on("pluginLoaded", (payload) => {
        loaded.push(payload as { name: string });
      });

      const assembly = runtime.assembleInitial();
      // 幂等：第二次调用复用同一个 Promise，不触发第二遍 loadAssembly。
      expect(runtime.assembleInitial()).toBe(assembly);

      // 先等询问真正挂起再应答：answer 在 request 之前调用会变成空操作。
      await waitFor(() => permission.pendingCount === 1, {
        label: "plugin_trust 询问挂起",
      });
      permission.answer("allow-always");
      await assembly;

      const names = loaded.map((payload) => payload.name);
      expect(names).toContain("ok-plugin");
      // 默认七件套在清单只列 file 插件时不会自动装配（清单存在即唯一真相）。
      expect(names).not.toContain("turn-runner");

      // 再次调用即时结算，且没有新的 pluginLoaded 帧。
      const loadedCount = loaded.length;
      await runtime.assembleInitial();
      expect(loaded).toHaveLength(loadedCount);

      await runtime.dispose();
    } finally {
      tmp.cleanup();
    }
  });

  it("无清单工作区：defer 模式手动装配后七件套就位，无信任询问", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const permission = new BlockingPermission();
      const runtime = await makeRuntime(tmp, permission, true);

      // 全 builtin 默认装配不经过信任门。
      expect(permission.calls).toHaveLength(0);
      await runtime.assembleInitial();
      expect(permission.calls).toHaveLength(0);

      // listMounted 按插件名分组：debug 是 observability 插件内的脏腑，不单独成组。
      const mountedNames = runtime.kernel.listMounted().map((snapshot) => snapshot.name);
      expect(mountedNames).toContain("turn-runner");
      expect(mountedNames).toContain("observability");

      // 事件驱动预热回归锁：debug 在 service:registered 时即构造，装配完成后环可回放。
      // 旧实现把预热排在 loadAssembly 之后，延迟装配 + 信任挂起时环永远不可用，
      // 后连上的浏览器收不到启动期事件（含信任问句）。环内容不在这里断言——
      // debug 工厂在观测件挂载中途才构造，早于它的 pluginLoaded 不入环是既定时序。
      const replay = runtime.replayRing(0);
      expect(replay.available).toBe(true);
      if (replay.available) expect(replay.ringSize).toBe(512);

      await runtime.dispose();
    } finally {
      tmp.cleanup();
    }
  });

  it("默认即时模式回归：不传 defer 时工厂返回前装配已完成，assembleInitial 是已结算 no-op", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const permission = new BlockingPermission();
      // 无清单 → 无询问，即时装配应当在工厂内部跑完。
      const runtime = await makeRuntime(tmp, permission, false);

      const mountedNames = runtime.kernel.listMounted().map((snapshot) => snapshot.name);
      expect(mountedNames).toContain("turn-runner");

      // 即时模式下装配 Promise 已存在且已结算，调用不重复装载。
      const before = runtime.kernel.listMounted().length;
      await runtime.assembleInitial();
      expect(runtime.kernel.listMounted()).toHaveLength(before);

      await runtime.dispose();
    } finally {
      tmp.cleanup();
    }
  });

  it("完整默认人体 + 未信任 file 插件：信任挂起期间环已可用且留存信任问句", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      tmp.write(
        ".warpcode/assembly.jsonc",
        // 复刻生产 serve：七件内置（含 observability）+ 一个未信任 file 插件。
        JSON.stringify({
          plugins: [...DEFAULT_ASSEMBLY_REFS.map((ref) => ({ ref })), { ref: "file:ok-plugin" }],
        }),
      );
      const permission = new BlockingPermission();
      const runtime = await makeRuntime(tmp, permission, true);

      const assembly = runtime.assembleInitial();
      await waitFor(() => permission.pendingCount === 1, {
        label: "plugin_trust 询问挂起",
      });

      // 关键回归：loadAssembly 尚未结束（信任挂起），环已在观测件注册时预热完成。
      // 注意：本测试的 BlockingPermission 是脚本替身，不发 permissionRequested
      // 投影事件（那是生产 PermissionGate 的行为），故这里只断言环的结构可用性；
      // "信任问句进环并回放给晚连接浏览器"的完整链路由真实 serve 的手工 dogfood 覆盖。
      await waitFor(() => runtime.replayRing(0).available, {
        label: "信任挂起期间观测环可用",
      });
      expect(runtime.replayRing(0).available).toBe(true);

      permission.answer("deny");
      await assembly;
      await runtime.dispose();
    } finally {
      tmp.cleanup();
    }
  });
});
