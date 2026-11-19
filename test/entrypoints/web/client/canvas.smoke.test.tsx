/**
 * @vitest-environment jsdom
 *
 * β4 装配画布冒烟：素材选择 → 接线 → diff → 保存的交互链路。
 * 纯函数（diff/校验）在 canvas-pure.test.ts，本文件锁 React 接线与 store 协作。
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { UiFakeCarrier } from "./support/fake-carrier.js";
import { ClientStore } from "../../../../src/entrypoints/web/client/src/lib/store.js";
import { StoreContext } from "../../../../src/entrypoints/web/client/src/store-context.js";
import { FilesClientContext } from "../../../../src/entrypoints/web/client/src/views/studio/studio-client-context.js";
import { PluginFilesClient } from "../../../../src/entrypoints/web/client/lib/plugin-files-client.js";
import { CanvasView } from "../../../../src/entrypoints/web/client/src/views/canvas/canvas-view.js";
import type { MaterialEntry } from "../../../../src/entrypoints/web/client/src/lib/contract.js";

const BASE = "http://127.0.0.1:4317";

/** 只实现画布首挂载需要的 manifest 端点；其余 URL 回 404 让异常显形。 */
function manifestFetch(): (input: unknown) => Promise<Response> {
  return async (input: unknown) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/plugins/manifest") {
      return {
        status: 200,
        async json() {
          return {
            manifest: {
              plugins: [{ ref: "file:demo", kind: "file", name: "demo", enabled: true }],
              meridians: [],
              bindings: [],
            },
          };
        },
      } as Response;
    }
    throw new Error(`未预期的 fetch：${url.pathname}`);
  };
}

const needleMaterial: MaterialEntry = {
  plugin: "demo",
  export: "markNeedle",
  kind: "needle",
  title: "标记针",
  needleKind: "observe",
};

function renderCanvas() {
  const carrier = new UiFakeCarrier();
  carrier.materials = [needleMaterial];
  const store = new ClientStore(carrier);
  const filesClient = new PluginFilesClient(BASE, { fetchImpl: manifestFetch() });
  render(
    <StrictMode>
      <StoreContext.Provider value={store}>
        <FilesClientContext.Provider value={filesClient}>
          <CanvasView />
        </FilesClientContext.Provider>
      </StoreContext.Provider>
    </StrictMode>,
  );
  return { carrier, store };
}

afterEach(() => {
  cleanup();
});

describe("v2 web client 装配画布冒烟", () => {
  it("素材出现后可选择、接针到 central 穴道，diff 变脏并发出 assemblySave", async () => {
    const { carrier } = renderCanvas();

    // 素材来自 materialsResult 折叠进 state.materials。
    const materialButton = await screen.findByRole("button", { name: /标记针/ });
    fireEvent.click(materialButton);

    // 接线面板出现经络/穴道选择（central 是代码经络，常量表自带六槽）。
    // 用 combobox role 精确定位，避免与面板标题/新建输入框的"经络"文案冲突。
    const meridianSelect = await screen.findByRole("combobox", { name: /经络/ });
    fireEvent.change(meridianSelect, { target: { value: "central" } });
    const pointSelect = screen.getByRole("combobox", { name: /穴道/ });
    fireEvent.change(pointSelect, { target: { value: "before:mou" } });

    fireEvent.click(screen.getByRole("button", { name: "添加接线" }));

    // diff 条是唯一含"+1 接线"的元素；保存按钮随之可用。
    expect(await screen.findByText(/\+1 接线/)).toBeTruthy();
    const saveButton = screen.getByRole("button", { name: "保存并重装载" });
    expect(saveButton.hasAttribute("disabled")).toBe(false);
    // 接线 chip 也渲染出来（素材行与 chip 都含导出名，故用 getAll 断言至少两处）。
    expect(screen.getAllByText(/markNeedle/).length).toBeGreaterThanOrEqual(2);

    fireEvent.click(saveButton);
    await waitFor(() => {
      const saved = carrier.commands.find((c) => c.kind === "assemblySave");
      expect(saved).toBeTruthy();
    });
    const saved = carrier.commands.find((c) => c.kind === "assemblySave");
    expect(saved).toMatchObject({ kind: "assemblySave" });
    if (saved?.kind === "assemblySave") {
      expect(saved.bindings).toHaveLength(1);
    }
  });

  it("无素材时显空态提示，不误导用户去拖拽", async () => {
    const carrier = new UiFakeCarrier();
    carrier.materials = [];
    const store = new ClientStore(carrier);
    const filesClient = new PluginFilesClient(BASE, { fetchImpl: manifestFetch() });
    render(
      <StoreContext.Provider value={store}>
        <FilesClientContext.Provider value={filesClient}>
          <CanvasView />
        </FilesClientContext.Provider>
      </StoreContext.Provider>,
    );
    expect(await screen.findByText(/暂无素材/)).toBeTruthy();
  });
});
