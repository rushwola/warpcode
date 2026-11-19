// @vitest-environment jsdom
/**
 * 客户端 jsdom 冒烟（spec §8.3/§8.4，M4 出口）。
 * 纯逻辑归 reducer/store 纯函数测，这里只锁组件契约：视图空态、权限三按钮、
 * 中断禁用态、侧栏 localStorage、StrictMode 双挂载不重复订阅。不开真 socket。
 */
import { afterEach, describe, expect, it } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "../../../../src/entrypoints/web/client/src/app.js";
import { ClientStore } from "../../../../src/entrypoints/web/client/src/lib/store.js";
import { loadStoredView } from "../../../../src/entrypoints/web/client/src/lib/use-store.js";
import { resetSettingsForTests } from "../../../../src/entrypoints/web/client/src/lib/settings.js";
import {
  clearPluginSlotsForTests,
  registerPluginSlot,
} from "../../../../src/entrypoints/web/client/src/lib/plugin-slots.js";
import { PluginFilesClient } from "../../../../src/entrypoints/web/client/lib/plugin-files-client.js";
import { FilesClientContext } from "../../../../src/entrypoints/web/client/src/views/studio/studio-client-context.js";
import { UiFakeCarrier } from "./support/fake-carrier.js";

/**
 * 装配视图挂载即拉 REST 名录（β3 M4 起 AssemblyView 消费 FilesClient）。
 * app 冒烟不验证文件面行为（归 studio/assembly 两个专用冒烟），只给空名录最小桩，
 * 让装配树在缺观测人体等既有用例里继续走自己的空态分支而不被 Provider 缺失炸掉。
 */
const stubFilesFetch = (async (input: unknown): Promise<Response> => {
  const url = new URL(String(input));
  if (url.pathname === "/api/plugins") {
    return { status: 200, async json() { return { plugins: [] }; } } as unknown as Response;
  }
  return {
    status: 404,
    async json() {
      return { error: { name: "NotFoundError", message: "app 冒烟桩无此路由" } };
    },
  } as unknown as Response;
}) as typeof fetch;

function renderApp(): { store: ClientStore; carrier: UiFakeCarrier } {
  const carrier = new UiFakeCarrier();
  const store = new ClientStore(carrier);
  const filesClient = new PluginFilesClient("http://127.0.0.1:4317", { fetchImpl: stubFilesFetch });
  render(
    <StrictMode>
      <FilesClientContext.Provider value={filesClient}>
        <App store={store} />
      </FilesClientContext.Provider>
    </StrictMode>,
  );
  return { store, carrier };
}

/** 按 label 收窄到原生 select（getByLabelText 默认返回 HTMLElement，读 .value 需收窄）。 */
function settingSelect(label: string): HTMLSelectElement {
  return screen.getByLabelText(label) as HTMLSelectElement;
}

/** 读元素上的正文字号 token 字面量（区域缩放整组写入六个 token，--w-font-md 是代表项）。 */
function fontMdToken(element: HTMLElement): string {
  return element.style.getPropertyValue("--w-font-md");
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  clearPluginSlotsForTests();
  resetSettingsForTests();
  // useFontScaleEffect 会把变量写到 documentElement，清掉避免跨用例残留。
  document.documentElement.removeAttribute("style");
});

describe("v2 web client 冒烟：壳与空态", () => {
  it("首渲染显示欢迎态与分两区的四个工作区导航，StrictMode 双挂载不炸", () => {
    renderApp();
    expect(screen.getByText(/Warpcode v2 · 经络观测台/)).toBeTruthy();
    // C1：侧栏只留四个全屏视图，按 使用/创作 两区组织；观测入口移到底栏全局开关。
    for (const label of ["对话", "装配树", "部件", "画布"]) {
      expect(screen.getByRole("button", { name: new RegExp(label) })).toBeTruthy();
    }
    expect(screen.getByRole("heading", { name: "使用" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "创作" })).toBeTruthy();
    // 观测不再是侧栏顶级项。
    expect(screen.queryByRole("button", { name: /^事件流/ })).toBeNull();
    expect(screen.getByRole("button", { name: /观测/ })).toBeTruthy();
  });

  it("观测人体缺席时观测抽屉两个 tab 都显空态", () => {
    renderApp();
    // C1：经底栏全局开关打开抽屉，再在抽屉内部切 tab。
    fireEvent.click(screen.getByRole("button", { name: /观测/ }));
    expect(screen.getByText(/观测人体未装载/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "时间线" }));
    expect(screen.getByText(/观测人体未装载/)).toBeTruthy();
    // 装配树仍是侧栏独立视图，自带观测缺席空态。
    fireEvent.click(screen.getByRole("button", { name: /装配树/ }));
    expect(screen.getByText(/观测人体未装载/)).toBeTruthy();
  });

  it("侧栏收缩写 localStorage，loadStoredView 能读回 rail 态", () => {
    renderApp();
    const collapse = screen.getByTitle("收缩侧栏");
    fireEvent.click(collapse);
    expect(loadStoredView()?.rail).toBe("rail");
    // 再点一次恢复展开。
    fireEvent.click(screen.getByTitle("展开侧栏"));
    expect(loadStoredView()?.rail).toBe("expanded");
  });

  it("C1：观测开关在工作区可开/关抽屉，在装配树全屏页禁用", () => {
    renderApp();
    const toggle = screen.getByRole("button", { name: /观测/ });
    // 初始抽屉关闭，开关未按下。
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelectorAll("aside")).toHaveLength(1); // 仅侧栏

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelectorAll("aside")).toHaveLength(2); // 侧栏 + 观测抽屉

    // 再点收起。
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelectorAll("aside")).toHaveLength(1);

    // 装配树全屏独占：开关禁用且带说明 title。
    fireEvent.click(screen.getByRole("button", { name: /装配树/ }));
    const onAssembly = screen.getByRole("button", { name: /观测/ });
    expect((onAssembly as HTMLButtonElement).disabled).toBe(true);
    expect(onAssembly.title).toContain("装配树全屏独占");
  });
});

describe("v2 web client 冒烟：对话流与权限卡", () => {
  it("连接未开时输入框禁用，open 后可发送并乐观插用户气泡", () => {
    const { carrier } = renderApp();
    const input = screen.getByRole("textbox", { name: "消息输入框" }) as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);

    act(() => carrier.emitStatus("open"));
    expect(input.disabled).toBe(false);

    fireEvent.change(input, { target: { value: "总结这个仓库" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.getByText("总结这个仓库")).toBeTruthy();
    expect(carrier.commands.at(-1)).toMatchObject({ kind: "sendUserMessage", text: "总结这个仓库" });
  });

  it("单栏时间线：双方消息都带角色标签，身份不再靠左右位置区分", () => {
    const { carrier } = renderApp();
    act(() => carrier.emitStatus("open"));
    const input = screen.getByRole("textbox", { name: "消息输入框" });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    act(() => carrier.emitFrame(1, "turnStarted", { turnId: "t-1" }));
    act(() => carrier.emitFrame(2, "textDelta", { text: "在的" }));

    // 两个角色标签同屏存在：dogfood 改造后所有消息锚定左边缘垂直排列。
    expect(screen.getByText("你")).toBeTruthy();
    expect(screen.getByText("助手")).toBeTruthy();
    expect(screen.getByText("你好")).toBeTruthy();
    expect(screen.getByText("在的")).toBeTruthy();
  });

  it("每条消息气泡上方渲染淡灰时间行：短格式文本 + 完整时间 title", () => {
    const { carrier } = renderApp();
    act(() => carrier.emitStatus("open"));
    const input = screen.getByRole("textbox", { name: "消息输入框" });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    act(() => carrier.emitFrame(1, "turnStarted", { turnId: "t-1" }));
    act(() => carrier.emitFrame(2, "textDelta", { text: "在的" }));

    // 两条消息各一个 <time>：今天的消息只显 HH:MM，完整秒级时间挂在 title 上。
    const timeEls = screen.getAllByRole("time");
    expect(timeEls).toHaveLength(2);
    for (const el of timeEls) {
      expect(el.textContent).toMatch(/^\d{2}:\d{2}$/);
      expect(el.getAttribute("title")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      expect(el.getAttribute("datetime")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
    // 时间行位于角色标签之前（气泡上方而不是下方）：对角色标签而言 <time> 是前驱节点。
    expect(screen.getByText("你").compareDocumentPosition(timeEls[0]) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(screen.getByText("助手").compareDocumentPosition(timeEls[1]) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it("刷新后环回放：仅靠投影帧重建用户气泡，不依赖本地乐观态", () => {
    const { carrier } = renderApp();
    // 不经过输入框发送（模拟刷新后无任何本地状态），直接投递环回放帧。
    act(() => carrier.emitFrame(1, "userMessageStarted", { turnId: "t-r", text: "刷新前的提问" }));
    act(() => carrier.emitFrame(2, "turnStarted", { turnId: "t-r" }));
    act(() => carrier.emitFrame(3, "textDelta", { text: "刷新后的回答" }));

    expect(screen.getByText("你")).toBeTruthy();
    expect(screen.getByText("刷新前的提问")).toBeTruthy();
    expect(screen.getByText("刷新后的回答")).toBeTruthy();
    // 用户气泡只出现一次：回放路径没有本地乐观气泡可认领，不会重复。
    expect(screen.getAllByText("你")).toHaveLength(1);
  });

  it("完整 turn：流式 markdown 气泡 + 工具卡懒展开", async () => {
    const { carrier } = renderApp();
    act(() => carrier.emitStatus("open"));
    act(() => carrier.emitFrame(1, "turnStarted", { turnId: "t-1" }));
    act(() => carrier.emitFrame(2, "textDelta", { text: "**结果**：" }));
    act(() => carrier.emitFrame(3, "textDelta", { text: "一切正常" }));
    act(() => carrier.emitFrame(4, "toolCallStarted", { toolCallId: "tc-1", name: "read_file" }));
    act(() =>
      carrier.emitFrame(5, "toolCallFinished", {
        toolCallId: "tc-1",
        isError: false,
        outputBytes: 18,
      }),
    );
    act(() => carrier.emitFrame(6, "turnComplete", { turnId: "t-1", reason: "normal" }));

    // markdown 已消毒渲染：<strong> 拆了文本节点，按 <p> 整体 textContent 断言。
    const paragraph = screen.getByText((_, element) => element?.tagName === "P" && element.textContent === "结果：一切正常");
    expect(paragraph).toBeTruthy();

    // 点击工具卡触发 debugQuery:messages 懒展开，正文回填。
    const toolCard = screen.getByRole("button", { name: /read_file/ });
    expect(toolCard.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      fireEvent.click(toolCard);
    });
    expect(await screen.findByText("file contents here")).toBeTruthy();
    expect(toolCard.getAttribute("aria-expanded")).toBe("true");
    const query = carrier.commands.find((command) => command.kind === "debugQuery");
    expect(query).toMatchObject({ query: "messages", turnId: "t-1" });

    // 再点一次收起：正文隐藏、摘要仍在，detail 缓存不丢。
    fireEvent.click(toolCard);
    expect(screen.queryByText("file contents here")).toBeNull();
    expect(toolCard.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(/点击展开正文/)).toBeTruthy();

    // 第三次点击重新展开：命中 store 缓存，不允许产生第二个 debugQuery 请求。
    fireEvent.click(toolCard);
    expect(screen.getByText("file contents here")).toBeTruthy();
    const queries = carrier.commands.filter((command) => command.kind === "debugQuery");
    expect(queries).toHaveLength(1);
  });

  it("文本与工具卡按事件时间交错渲染：前置文本 → 工具卡 → 后置文本的 DOM 次序", () => {
    const { carrier } = renderApp();
    act(() => carrier.emitFrame(1, "turnStarted", { turnId: "t-i" }));
    act(() => carrier.emitFrame(2, "textDelta", { text: "前置说明" }));
    act(() =>
      carrier.emitFrame(3, "toolCallStarted", { toolCallId: "tc-i", name: "bash" }),
    );
    act(() =>
      carrier.emitFrame(4, "toolCallFinished", {
        toolCallId: "tc-i",
        isError: false,
        outputBytes: 12,
      }),
    );
    act(() => carrier.emitFrame(5, "textDelta", { text: "后置结论" }));

    const before = screen.getByText("前置说明");
    const toolCard = screen.getByRole("button", { name: /bash/ });
    const after = screen.getByText("后置结论");

    // 两段文本各自独立成块（不被拼进同一个 markdown 容器）。
    expect(before.parentElement).not.toBe(after.parentElement);

    // 文档位置严格按 文本 → 工具 → 文本 排列（DOCUMENT_POSITION_FOLLOWING = 4）。
    expect(before.compareDocumentPosition(toolCard) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(toolCard.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it("普通工具授权显三按钮，联网级隐藏始终允许，点击可应答", () => {
    const { carrier } = renderApp();
    act(() =>
      carrier.emitFrame(1, "permissionRequested", {
        requestId: "p-1",
        kind: "tool_confirm",
        tool: "bash",
        risk: "workspace_write",
        title: "执行命令",
        detail: "npm test",
      }),
    );
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByRole("button", { name: /仅本次/ })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /始终允许/ })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /拒绝/ })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: /仅本次/ }));
    expect(carrier.commands.at(-1)).toMatchObject({
      kind: "respondPermission",
      requestId: "p-1",
      response: "allow-once",
    });

    act(() =>
      carrier.emitFrame(2, "permissionRequested", {
        requestId: "p-2",
        kind: "tool_confirm",
        tool: "web_fetch",
        risk: "network_or_external",
        title: "外部请求",
        detail: "https://example.com",
      }),
    );
    const networkDialog = screen.getByRole("alertdialog");
    expect(within(networkDialog).queryByRole("button", { name: /始终允许/ })).toBeNull();
    expect(within(networkDialog).getAllByRole("button")).toHaveLength(2);
  });

  it("插件信任卡同样三按钮且 turn 终态清扫权限卡", () => {
    const { carrier } = renderApp();
    act(() =>
      carrier.emitFrame(1, "permissionRequested", {
        requestId: "p-3",
        kind: "plugin_trust",
        plugin: "demo",
        hash: "abc123",
      }),
    );
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    act(() => carrier.emitFrame(2, "turnAborted", { turnId: "t-9" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("中断按钮仅在 running/waiting_permission 可点", () => {
    const { carrier } = renderApp();
    const abort = screen.getByTitle(/中断当前 turn/);
    expect(abort.hasAttribute("disabled")).toBe(true);

    act(() => carrier.emitFrame(1, "statusChanged", { state: "running" }));
    expect(abort.hasAttribute("disabled")).toBe(false);

    act(() => carrier.emitFrame(2, "statusChanged", { state: "waiting_permission" }));
    expect(abort.hasAttribute("disabled")).toBe(false);

    act(() => carrier.emitFrame(3, "statusChanged", { state: "done" }));
    expect(abort.hasAttribute("disabled")).toBe(true);
  });

  it("单帧经 StrictMode 双挂载只产生一个助手气泡", () => {
    const { carrier } = renderApp();
    act(() => carrier.emitFrame(1, "turnStarted", { turnId: "t-x" }));
    expect(screen.getAllByText("思考中…")).toHaveLength(1);
  });
});

describe("v2 web client 冒烟：断线重连（M4）", () => {
  it("closed 后自动退避重连：重连期禁输入，恢复后启用且按水位续流", async () => {
    const { carrier } = renderApp();
    const input = screen.getByRole("textbox", { name: "消息输入框" }) as HTMLTextAreaElement;
    act(() => carrier.emitStatus("open"));
    expect(input.disabled).toBe(false);

    // 先推进水位，重连 URL 的 ?since 必须带上它。
    act(() => carrier.emitFrame(5, "logEntry", {}));
    act(() => carrier.emitStatus("closed"));
    expect(input.disabled).toBe(true);
    expect(screen.getByText(/连接：已断开/)).toBeTruthy();

    // 自动重连定时器（首轮 250ms 档）触发假载体的 connecting→open→_hello 恢复序列。
    await waitFor(() => expect(input.disabled).toBe(false), { timeout: 2000 });
    expect(screen.getByText(/连接：已连接/)).toBeTruthy();
    expect(carrier.lastSince).toBe(5);
  });
});

describe("v2 web client 冒烟：pluginEvent 槽位缝（spec §4.3）", () => {
  it("注册的槽位渲染信封，未注册插件静默无渲染，Disposer 退订后停画", () => {
    const { carrier } = renderApp();
    const dispose = registerPluginSlot("slot-demo", (envelope) => (
      <div data-testid="slot-demo">
        {envelope.kind}:{JSON.stringify(envelope.payload)}
      </div>
    ));

    act(() =>
      carrier.emitFrame(1, "pluginEvent", {
        plugin: "slot-demo",
        kind: "ping",
        payload: { n: 42 },
      }),
    );
    expect(screen.getByTestId("slot-demo").textContent).toBe('ping:{"n":42}');

    // 别的插件发信封：没有槽位，不渲染任何东西。
    act(() =>
      carrier.emitFrame(2, "pluginEvent", { plugin: "other", kind: "x", payload: null }),
    );
    expect(screen.queryAllByTestId("slot-demo")).toHaveLength(1);

    // 退订后同插件新信封不再出画面（旧信封随 state 保留但不再有渲染器）。
    dispose();
    act(() =>
      carrier.emitFrame(3, "pluginEvent", { plugin: "slot-demo", kind: "pong", payload: {} }),
    );
    expect(screen.queryByTestId("slot-demo")).toBeNull();
  });

  it("坏信封不进槽位数据源，界面不炸", () => {
    const { carrier, store } = renderApp();
    registerPluginSlot("slot-demo", () => <div data-testid="slot-demo">x</div>);
    act(() => carrier.emitFrame(1, "pluginEvent", { plugin: "slot-demo" }));
    expect(store.getState().pluginEvents).toHaveLength(0);
    expect(screen.queryByTestId("slot-demo")).toBeNull();
  });
});

describe("v2 web client 冒烟：系统设置弹窗与分区字号", () => {
  it("齿轮入口打开弹窗：一个全局 + 四个区域共五个下拉，初始全局标准、区域全跟随", () => {
    renderApp();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByTitle(/系统设置/));
    const dialog = screen.getByRole("dialog");
    const selects = within(dialog).getAllByRole("combobox") as HTMLSelectElement[];
    expect(selects).toHaveLength(5);

    expect(settingSelect("全局字体").value).toBe("standard");
    for (const label of ["左侧导航", "主区域（会话 / 装配树）", "用户输入区", "右侧抽屉"]) {
      // 空串即"跟随"哨兵值。
      expect(settingSelect(label).value).toBe("");
    }
  });

  it("全局下拉改档即时把整组字号 token 写到根元素并持久化，Esc 关闭弹窗", () => {
    renderApp();
    fireEvent.click(screen.getByTitle(/系统设置/));

    fireEvent.change(settingSelect("全局字体"), {
      target: { value: "large" },
    });
    expect(fontMdToken(document.documentElement)).toBe("calc(15px * 1.15)");
    // 整组阶梯都被覆写，不只是正文一个 token（抽查标题档）。
    expect(document.documentElement.style.getPropertyValue("--w-font-xl")).toBe(
      "calc(22px * 1.15)",
    );
    expect(JSON.parse(localStorage.getItem("warpcode-web-settings") ?? "{}")).toEqual({
      fontScaleId: "large",
      regions: { sidebar: null, main: null, composer: null, drawer: null },
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("侧栏区域档写在 aside 容器，选回跟随则清除整组 inline token 交回继承", () => {
    renderApp();
    // 抽屉未开时页面只有侧栏一个 aside。
    const sidebar = document.querySelector("aside") as HTMLElement;
    expect(fontMdToken(sidebar)).toBe("");

    fireEvent.click(screen.getByTitle(/系统设置/));
    fireEvent.change(settingSelect("左侧导航"), {
      target: { value: "large" },
    });
    expect(fontMdToken(sidebar)).toBe("calc(15px * 1.15)");

    fireEvent.change(settingSelect("左侧导航"), {
      target: { value: "" },
    });
    expect(fontMdToken(sidebar)).toBe("");
  });

  it("主区域档写在 main，输入区跟随态不写自己的 token（靠 DOM 继承穿过 main）", () => {
    renderApp();
    fireEvent.click(screen.getByTitle(/系统设置/));

    fireEvent.change(settingSelect("主区域（会话 / 装配树）"), {
      target: { value: "xlarge" },
    });
    const main = screen.getByRole("main");
    expect(fontMdToken(main)).toBe("calc(15px * 1.3)");

    // composer 仍是跟随：无 inline 覆写，实际字号经 CSS 继承拿到 main 的 1.3×。
    // vitest 不注入 CSS Module 类名，按 DOM 结构定位——composer 就是输入框的直接父元素。
    const composer = screen.getByRole("textbox", { name: "消息输入框" })
      .parentElement as HTMLElement;
    expect(fontMdToken(composer)).toBe("");

    // 输入区显式选档后就近覆写，不再跟随 main。
    fireEvent.change(settingSelect("用户输入区"), {
      target: { value: "compact" },
    });
    expect(fontMdToken(composer)).toBe("calc(15px * 0.9)");
  });

  it("抽屉区域档落在抽屉 aside（打开后验证）", () => {
    renderApp();
    // C1：经底栏全局观测开关开抽屉，让第二个 aside 挂载。
    fireEvent.click(screen.getByRole("button", { name: /观测/ }));
    fireEvent.click(screen.getByTitle(/系统设置/));
    fireEvent.change(settingSelect("右侧抽屉"), {
      target: { value: "xxlarge" },
    });

    const asides = document.querySelectorAll("aside");
    expect(asides).toHaveLength(2);
    expect(fontMdToken(asides[1])).toBe("calc(15px * 1.5)");
  });

  it("点遮罩关闭，点弹窗本体不误关", () => {
    renderApp();
    fireEvent.click(screen.getByTitle(/系统设置/));
    const dialog = screen.getByRole("dialog");

    fireEvent.click(dialog);
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.click(dialog.parentElement as HTMLElement);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("模拟刷新：持久化的全局与区域档在重挂载后分别恢复到根与容器", () => {
    localStorage.setItem(
      "warpcode-web-settings",
      JSON.stringify({
        fontScaleId: "xlarge",
        regions: { sidebar: "large", main: null, composer: null, drawer: null },
      }),
    );
    renderApp();
    // main.tsx 的预绘制不在测试路径，这里由 useFontScaleEffect/区域 ref effect 兜底应用。
    expect(fontMdToken(document.documentElement)).toBe("calc(15px * 1.3)");
    const sidebar = document.querySelector("aside") as HTMLElement;
    expect(fontMdToken(sidebar)).toBe("calc(15px * 1.15)");
  });

  it("恢复默认：全局回标准档、四个区域全部回跟随，inline 覆写被清除", () => {
    renderApp();
    fireEvent.click(screen.getByTitle(/系统设置/));
    const dialog = screen.getByRole("dialog");

    fireEvent.change(settingSelect("全局字体"), {
      target: { value: "xxlarge" },
    });
    fireEvent.change(settingSelect("左侧导航"), {
      target: { value: "compact" },
    });
    expect(fontMdToken(document.documentElement)).toBe("calc(15px * 1.5)");

    fireEvent.click(within(dialog).getByRole("button", { name: "恢复默认" }));
    expect(fontMdToken(document.documentElement)).toBe("calc(15px * 1)");
    expect(fontMdToken(document.querySelector("aside") as HTMLElement)).toBe("");
    expect(JSON.parse(localStorage.getItem("warpcode-web-settings") ?? "{}")).toEqual({
      fontScaleId: "standard",
      regions: { sidebar: null, main: null, composer: null, drawer: null },
    });
  });
});
