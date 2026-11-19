// @vitest-environment jsdom
/**
 * iframe 宿主 jsdom 冒烟（β3 M4，spec §7.2/§7.4）。
 * jsdom 不强制 sandbox 隔离语义（opaque origin/封网属浏览器事实，归 dogfood），
 * 这里只钉组件契约：sandbox 属性字符串、src 形状、hash 换世代整卡重建、
 * 卸载即摘、tab 切换只隐藏不卸载。协议安全判定由 bridge-protocol/宿主单测站岗。
 */
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "../../../../src/entrypoints/web/client/src/app.js";
import { ClientStore } from "../../../../src/entrypoints/web/client/src/lib/store.js";
import { resetSettingsForTests } from "../../../../src/entrypoints/web/client/src/lib/settings.js";
import { PluginFilesClient } from "../../../../src/entrypoints/web/client/lib/plugin-files-client.js";
import { FilesClientContext } from "../../../../src/entrypoints/web/client/src/views/studio/studio-client-context.js";
import { UiFakeCarrier } from "./support/fake-carrier.js";

/** 最小文件面桩：本冒烟不触发任何 REST，iframe src 只是字符串拼装。 */
const stubFilesFetch = (async (input: unknown): Promise<Response> => {
  const url = new URL(String(input));
  if (url.pathname === "/api/plugins") {
    return {
      status: 200,
      async json() {
        return { plugins: [] };
      },
    } as unknown as Response;
  }
  return {
    status: 404,
    async json() {
      return { error: { name: "NotFoundError", message: "冒烟桩无此路由" } };
    },
  } as unknown as Response;
}) as typeof fetch;

function renderApp(): { store: ClientStore; carrier: UiFakeCarrier } {
  const carrier = new UiFakeCarrier();
  const store = new ClientStore(carrier);
  const filesClient = new PluginFilesClient("http://127.0.0.1:4317", {
    fetchImpl: stubFilesFetch,
  });
  render(
    <FilesClientContext.Provider value={filesClient}>
      <App store={store} />
    </FilesClientContext.Provider>,
  );
  return { store, carrier };
}

/** 打开抽屉并切到「插件」tab（C1：观测入口在底栏全局开关）。 */
function openPluginsTab(): void {
  fireEvent.click(screen.getByRole("button", { name: /观测/ }));
  fireEvent.click(screen.getByRole("tab", { name: "插件" }));
}

/** 取 iframe 所在的 frameLayer 包装 div（section → host → frameLayer 三层）。 */
function frameLayerOf(iframe: HTMLIFrameElement): HTMLElement {
  const layer = iframe.parentElement?.parentElement?.parentElement;
  if (!layer) throw new Error("frameLayer 结构缺失");
  return layer;
}

const loadedClientPlugin = (
  seq: number,
  name: string,
  artifactHash: string,
  carrier: UiFakeCarrier,
): void => {
  act(() => {
    carrier.emitFrame(seq, "pluginLoaded", {
      name,
      ref: `file:.warpcode/plugins/${name}`,
      client: { entry: "client/index.tsx", artifactHash },
    });
  });
};

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetSettingsForTests();
  document.documentElement.removeAttribute("style");
});

describe("iframe 宿主：空态与沙箱属性", () => {
  it("无 client 半插件时显引导空态", () => {
    renderApp();
    openPluginsTab();
    expect(screen.getByText(/没有带 client 半的已装载插件/)).toBeTruthy();
  });

  it("pluginLoaded 折叠出沙箱卡片：sandbox 显式无 same-origin，src 带 hash 与 frameId", () => {
    const { carrier } = renderApp();
    openPluginsTab();
    loadedClientPlugin(1, "demo-ui", "hash-aaa", carrier);

    const iframe = screen.getByTitle("demo-ui 的 client 半沙箱") as HTMLIFrameElement;
    // 安全关键属性：字面量精确匹配，任何 allow-same-origin 回归都会红盘。
    // jsdom 未实现 iframe.sandbox DOMTokenList，身份事实靠属性字符串断言，
    // 浏览器侧的 opaque origin 隔离留给 dogfood 实证。
    const sandbox = iframe.getAttribute("sandbox") ?? "";
    expect(sandbox).toBe("allow-scripts");
    expect(sandbox).not.toContain("allow-same-origin");

    const src = iframe.getAttribute("src") ?? "";
    expect(src).toContain("/api/plugin-artifacts/demo-ui/client");
    expect(src).toContain("hash=hash-aaa");
    expect(src).toMatch(/frameId=warpcode-frame-/);

    // 卡片头：插件名 + 信任态徽标 + data 锚点。
    expect(screen.getByText("已信任")).toBeTruthy();
    expect(document.querySelector('[data-plugin-frame="demo-ui"]')).toBeTruthy();
  });
});

describe("iframe 宿主：生命周期", () => {
  it("pluginUnloaded 摘除卡片并回到空态", () => {
    const { carrier } = renderApp();
    openPluginsTab();
    loadedClientPlugin(1, "demo-ui", "hash-aaa", carrier);
    expect(screen.getByTitle("demo-ui 的 client 半沙箱")).toBeTruthy();

    act(() => {
      carrier.emitFrame(2, "pluginUnloaded", { name: "demo-ui" });
    });
    expect(screen.queryByTitle("demo-ui 的 client 半沙箱")).toBeNull();
    expect(screen.getByText(/没有带 client 半的已装载插件/)).toBeTruthy();
  });

  it("artifactHash 变化整卡重建：新 iframe、新 src、新 frameId", () => {
    const { carrier } = renderApp();
    openPluginsTab();
    loadedClientPlugin(1, "demo-ui", "hash-aaa", carrier);
    const first = screen.getByTitle("demo-ui 的 client 半沙箱") as HTMLIFrameElement;
    const firstSrc = first.getAttribute("src") ?? "";
    const firstFrameId = new URL(firstSrc).searchParams.get("frameId");

    loadedClientPlugin(2, "demo-ui", "hash-bbb", carrier);
    const second = screen.getByTitle("demo-ui 的 client 半沙箱") as HTMLIFrameElement;
    expect(second).not.toBe(first);
    const secondSrc = second.getAttribute("src") ?? "";
    expect(secondSrc).toContain("hash=hash-bbb");
    expect(secondSrc).not.toContain("hash-aaa");
    const secondFrameId = new URL(secondSrc).searchParams.get("frameId");
    expect(secondFrameId).toBeTruthy();
    expect(secondFrameId).not.toBe(firstFrameId);
  });

  it("切走插件 tab 只隐藏不卸载（iframe 实例保留），切回重新可见", () => {
    const { carrier } = renderApp();
    openPluginsTab();
    loadedClientPlugin(1, "demo-ui", "hash-aaa", carrier);
    const iframe = screen.getByTitle("demo-ui 的 client 半沙箱") as HTMLIFrameElement;
    expect(frameLayerOf(iframe).hidden).toBe(false);

    fireEvent.click(screen.getByRole("tab", { name: "事件流" }));
    // 同一实例仍在文档里，只是外层加了 hidden。
    const hiddenIframe = screen.getByTitle("demo-ui 的 client 半沙箱") as HTMLIFrameElement;
    expect(hiddenIframe).toBe(iframe);
    expect(frameLayerOf(hiddenIframe).hidden).toBe(true);

    fireEvent.click(screen.getByRole("tab", { name: "插件" }));
    expect(frameLayerOf(iframe).hidden).toBe(false);
  });

  it("两个 client 半插件各一张卡片，src 按插件名隔离", () => {
    const { carrier } = renderApp();
    openPluginsTab();
    loadedClientPlugin(1, "demo-ui", "hash-a", carrier);
    loadedClientPlugin(2, "demo-other", "hash-b", carrier);

    const iframes = screen.getAllByTitle(/client 半沙箱/) as HTMLIFrameElement[];
    expect(iframes).toHaveLength(2);
    const srcs = iframes.map((frame) => frame.getAttribute("src") ?? "");
    expect(srcs.some((src) => src.includes("/plugin-artifacts/demo-ui/client"))).toBe(true);
    expect(srcs.some((src) => src.includes("/plugin-artifacts/demo-other/client"))).toBe(true);
  });
});
