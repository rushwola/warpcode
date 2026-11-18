// @vitest-environment jsdom
/**
 * 装配树三动作冒烟（β3 M4，spec §8.3）：Reload/Unmount/Mount 的指令投递、
 * 飞行禁用态、turn-runner 卸载确认、名录差集与脏信号重拉。
 *
 * 支架分工：
 *   - AssemblyFakeCarrier：UiFakeCarrier 的装配专用变体，debugQuery:assembly
 *     自动经名称通道配对快照（store 的等待者只订阅 on(name)），可选飞行门挂起 send；
 *   - 初始快照直接 dispatch 进 store，绕开挂载握手，让首渲染就是可操作装配树；
 *   - REST 名录走注假 fetchImpl 的真实 PluginFilesClient，差集逻辑因此被真链路覆盖。
 * 真实拓扑仍是服务端快照单一事实源：本文件不断言乐观 UI，只断言指令与重拉。
 */
import { afterEach, describe, expect, it } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { RuntimeCommand } from "../../../../src/v2/contract/commands.js";
import { PluginFilesClient } from "../../../../src/entrypoints/web/client/lib/plugin-files-client.js";
import type { AssemblyEntryView } from "../../../../src/entrypoints/web/client/lib/plugin-files-client.js";
import type { AssemblySnapshot } from "../../../../src/entrypoints/web/client/src/lib/contract.js";
import { ClientStore } from "../../../../src/entrypoints/web/client/src/lib/store.js";
import { StoreContext } from "../../../../src/entrypoints/web/client/src/store-context.js";
import { AssemblyView } from "../../../../src/entrypoints/web/client/src/views/assembly-view.js";
import { FilesClientContext } from "../../../../src/entrypoints/web/client/src/views/studio/studio-client-context.js";
import { UiFakeCarrier } from "./support/fake-carrier.js";

const BASE = "http://127.0.0.1:4317";

/** 两个已挂载插件的装配快照夹具：turn-runner 带资源，demo-needle 空资源。 */
const ASSEMBLY: AssemblySnapshot = {
  generatedAt: 1_700_000_000_000,
  plugins: [
    {
      name: "turn-runner",
      resourceCount: 3,
      services: ["turnRunner"],
      meridians: [],
      segments: [],
      needles: [{ meridian: "ren", point: "turn" }],
      subscriptions: ["turnStarted"],
      effects: [{ label: "turn-loop", settled: true }],
    },
    {
      name: "demo-needle",
      resourceCount: 1,
      services: [],
      meridians: [],
      segments: [],
      needles: [],
      subscriptions: [],
      effects: [],
    },
  ],
  meridians: [],
};

/** 名录：两个已挂载条目 + 一个未挂载 builtin + 一个被禁用的未挂载 file。 */
const DIRECTORY: AssemblyEntryView[] = [
  { ref: "builtin:core-zang", kind: "builtin", name: "core-zang", enabled: true },
  { ref: "file:turn-runner", kind: "file", name: "turn-runner", enabled: true },
  { ref: "file:demo-needle", kind: "file", name: "demo-needle", enabled: true },
  { ref: "file:idle-plugin", kind: "file", name: "idle-plugin", enabled: false },
];

/** 飞行门：关闭前所有 carrier.send 挂起，用于确定性观察按钮禁用态。 */
class FlightGate {
  private resolver: () => void = () => {};
  readonly promise: Promise<void>;

  constructor() {
    this.promise = new Promise<void>((resolve) => {
      this.resolver = resolve;
    });
  }

  release(): void {
    this.resolver();
  }
}

class AssemblyFakeCarrier extends UiFakeCarrier {
  /** 非 null 时 send 在记录指令后挂起，直到门放行。 */
  gate: FlightGate | null = null;

  constructor(private readonly assemblySnapshot: AssemblySnapshot) {
    super();
  }

  override async send(command: RuntimeCommand): Promise<void> {
    this.commands.push(command);
    // 装配重拉走名称通道配对：emitFrame 只到帧流通道，唤不醒 store 的 debugResult 等待者。
    if (command.kind === "debugQuery" && command.query === "assembly") {
      this.emitNamed("debugResult", {
        requestId: command.requestId,
        data: { available: true, query: "assembly", assembly: this.assemblySnapshot },
      });
    }
    if (this.gate) await this.gate.promise;
  }
}

/** 最小文件面 fetch 桩：装配视图只消费 GET /api/plugins 名录。 */
function makeFilesFetch(options: { fail?: boolean } = {}): typeof fetch {
  return (async (input: unknown): Promise<Response> => {
    if (options.fail) throw new Error("名录网络故障");
    const url = new URL(String(input));
    if (url.pathname === "/api/plugins") {
      return { status: 200, async json() { return { plugins: DIRECTORY }; } } as unknown as Response;
    }
    return {
      status: 404,
      async json() {
        return { error: { name: "NotFoundError", message: "装配冒烟桩无此路由" } };
      },
    } as unknown as Response;
  }) as typeof fetch;
}

interface Harness {
  carrier: AssemblyFakeCarrier;
  store: ClientStore;
}

function renderAssembly(options: { fetchFail?: boolean } = {}): Harness {
  const carrier = new AssemblyFakeCarrier(ASSEMBLY);
  const store = new ClientStore(carrier);
  // 先注快照再渲染：首帧即可操作装配树，不等任何握手时序。
  store.dispatch({
    type: "snapshot",
    data: { available: true, query: "assembly", assembly: ASSEMBLY },
  });
  const filesClient = new PluginFilesClient(BASE, {
    fetchImpl: makeFilesFetch({ fail: options.fetchFail }),
  });
  render(
    <StrictMode>
      <StoreContext.Provider value={store}>
        <FilesClientContext.Provider value={filesClient}>
          <AssemblyView />
        </FilesClientContext.Provider>
      </StoreContext.Provider>
    </StrictMode>,
  );
  return { carrier, store };
}

/** 按插件名定位其解剖 <details>：名字文本在 summary 内，details 是最近折叠容器。 */
function sectionOf(name: string): HTMLDetailsElement {
  return screen.getByText(name).closest("details") as HTMLDetailsElement;
}

/** 按插件名定位未挂载行（div.unmountedPlugin）。 */
function unmountedRowOf(name: string): HTMLElement {
  return screen.getByText(name).closest("div") as HTMLElement;
}

afterEach(() => {
  cleanup();
});

describe("v2 web client 装配树：名录差集与三动作渲染", () => {
  it("已挂载插件显 Reload/Unmount，名录差集条目显 Mount，禁用条目带已禁用标签", async () => {
    renderAssembly();
    // 名录异步落地后未挂载区才出现，先等它。
    expect(await screen.findByText("未挂载条目")).toBeTruthy();

    const demoSection = sectionOf("demo-needle");
    expect(within(demoSection).getByRole("button", { name: "Reload" })).toBeTruthy();
    expect(within(demoSection).getByRole("button", { name: "Unmount" })).toBeTruthy();

    // builtin 未挂载同轨可 Mount：内置身份不产生特权豁免。
    const builtinRow = unmountedRowOf("core-zang");
    expect(builtinRow.textContent).toMatch(/内置/);
    expect(within(builtinRow).getByRole("button", { name: "Mount" })).toBeTruthy();

    const idleRow = unmountedRowOf("idle-plugin");
    expect(idleRow.textContent).toMatch(/已禁用/);
    expect(within(idleRow).getByRole("button", { name: "Mount" })).toBeTruthy();

    // 标题不再是只读视图。
    expect(screen.getByRole("heading", { name: "装配树" })).toBeTruthy();
    expect(screen.queryByText(/只读/)).toBeNull();
  });
});

describe("v2 web client 装配树：动作指令与飞行态", () => {
  it("Reload 与普通插件 Unmount 直接投递对应指令，无确认弹窗", async () => {
    const { carrier } = renderAssembly();
    await screen.findByText("未挂载条目");
    const demoSection = sectionOf("demo-needle");
    const reloadBtn = within(demoSection).getByRole("button", { name: "Reload" }) as HTMLButtonElement;
    const unmountBtn = within(demoSection).getByRole("button", { name: "Unmount" }) as HTMLButtonElement;

    fireEvent.click(reloadBtn);
    await waitFor(() =>
      expect(carrier.commands.some((c) => c.kind === "pluginsReload" && c.name === "demo-needle")).toBe(true),
    );
    // 飞行结束按钮解禁后再点 Unmount：飞行锁期间禁用按钮本就不接收点击。
    await waitFor(() => expect(reloadBtn.disabled).toBe(false));
    fireEvent.click(unmountBtn);
    await waitFor(() =>
      expect(carrier.commands.some((c) => c.kind === "pluginsUnmount" && c.name === "demo-needle")).toBe(true),
    );
    // 非驱动插件不弹确认条。
    expect(screen.queryByText(/turn 回路将不可用/)).toBeNull();
  });

  it("飞行中同插件按钮全部禁用且不波及其余插件，放行后恢复", async () => {
    const { carrier } = renderAssembly();
    await screen.findByText("未挂载条目");
    const gate = new FlightGate();
    carrier.gate = gate;

    const demoSection = sectionOf("demo-needle");
    const reloadBtn = within(demoSection).getByRole("button", { name: "Reload" }) as HTMLButtonElement;
    const unmountBtn = within(demoSection).getByRole("button", { name: "Unmount" }) as HTMLButtonElement;
    fireEvent.click(unmountBtn);

    // 指令已投递但 Promise 挂起：飞行集合驱动两个按钮同禁用。
    await waitFor(() => expect(unmountBtn.disabled).toBe(true));
    expect(reloadBtn.disabled).toBe(true);
    expect(carrier.commands.at(-1)).toMatchObject({ kind: "pluginsUnmount", name: "demo-needle" });

    // 飞行态按插件名隔离：turn-runner 的按钮不受影响。
    const runnerSection = sectionOf("turn-runner");
    expect(within(runnerSection).getByRole("button", { name: "Reload" }).hasAttribute("disabled")).toBe(false);

    gate.release();
    await waitFor(() => expect(unmountBtn.disabled).toBe(false));
    expect(reloadBtn.disabled).toBe(false);
  });

  it("turn-runner 卸载先弹确认条：取消不发指令，确认后才投递", async () => {
    const { carrier } = renderAssembly();
    await screen.findByText("未挂载条目");
    const runnerSection = sectionOf("turn-runner");

    fireEvent.click(within(runnerSection).getByRole("button", { name: "Unmount" }));
    expect(await screen.findByText(/turn 回路将不可用/)).toBeTruthy();
    expect(carrier.commands.some((c) => c.kind === "pluginsUnmount")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText(/turn 回路将不可用/)).toBeNull());

    fireEvent.click(within(runnerSection).getByRole("button", { name: "Unmount" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认卸载" }));
    await waitFor(() =>
      expect(
        carrier.commands.some((c) => c.kind === "pluginsUnmount" && c.name === "turn-runner"),
      ).toBe(true),
    );
  });

  it("Mount 未挂载条目投递 pluginsMount 指令", async () => {
    const { carrier } = renderAssembly();
    await screen.findByText("未挂载条目");

    fireEvent.click(within(unmountedRowOf("idle-plugin")).getByRole("button", { name: "Mount" }));
    await waitFor(() =>
      expect(carrier.commands.some((c) => c.kind === "pluginsMount" && c.name === "idle-plugin")).toBe(true),
    );
  });
});

describe("v2 web client 装配树：脏信号与名录故障", () => {
  it("pluginLoaded 帧触发快照重拉，同 seq 重复帧被闸门拦掉不重拉", async () => {
    const { carrier } = renderAssembly();
    await screen.findByText("未挂载条目");

    const assemblyQueries = () =>
      carrier.commands.filter((c) => c.kind === "debugQuery" && c.query === "assembly");
    expect(assemblyQueries()).toHaveLength(0);

    act(() =>
      carrier.emitFrame(10, "pluginLoaded", { name: "demo-needle", ref: "file:demo-needle" }),
    );
    await waitFor(() => expect(assemblyQueries()).toHaveLength(1));

    // 同 seq 重传：store 的 seq 闸门在 reducer 前拦截，不产生新的变更信号。
    act(() =>
      carrier.emitFrame(10, "pluginLoaded", { name: "demo-needle", ref: "file:demo-needle" }),
    );
    act(() =>
      carrier.emitFrame(11, "pluginLoaded", { name: "turn-runner", ref: "file:turn-runner" }),
    );
    await waitFor(() => expect(assemblyQueries()).toHaveLength(2));
  });

  it("名录拉取失败显错误条，但已挂载拓扑照常渲染且动作可用", async () => {
    const { carrier } = renderAssembly({ fetchFail: true });
    expect(await screen.findByText(/装配名录读取失败/)).toBeTruthy();

    // 快照拓扑不依赖 REST 名录：三动作仍在，未挂载区缺席。
    const demoSection = sectionOf("demo-needle");
    fireEvent.click(within(demoSection).getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect(carrier.commands.some((c) => c.kind === "pluginsReload")).toBe(true),
    );
    expect(screen.queryByText("未挂载条目")).toBeNull();
  });
});
