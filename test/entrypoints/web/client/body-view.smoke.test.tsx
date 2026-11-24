/**
 * @vitest-environment jsdom
 *
 * v2.1-L1 人体库页冒烟：列表渲染、模板新建、绑定、导入入口、凭证检查。
 * 用实现了 BodyClient 接口的手工桩，不触真 fetch/store；HTTP 语义在 body-routes 测试覆盖。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { BodyClientContext } from "../../../../src/entrypoints/web/client/src/views/body/body-client-context.js";
import { BodyView } from "../../../../src/entrypoints/web/client/src/views/body/body-view.js";
import type {
  BodyLibraryEntryView,
  BodyReadinessView,
  StoredBodyView,
} from "../../../../src/entrypoints/web/client/lib/body-client.js";

function makeStubClient(entries: BodyLibraryEntryView[]) {
  let current: string | null = null;
  const readiness: Record<string, BodyReadinessView> = {};
  const calls: string[] = [];
  const client = {
    calls,
    async listBodies() {
      calls.push("list");
      return { bodies: entries };
    },
    async currentBinding() {
      calls.push("current");
      return { body: current };
    },
    async createFromTemplate(templateId: string, name: string, version: string): Promise<StoredBodyView> {
      calls.push("create");
      const ref = `${name}@${version}`;
      entries.push({
        name,
        version,
        ref,
        manifest: { name, version, primaryMeridian: "main", spiritSegment: "think" },
      });
      return { name, version, ref };
    },
    async bind(ref: string) {
      calls.push("bind");
      current = ref;
      return { ok: true as const, ref };
    },
    async readiness(ref: string) {
      calls.push("readiness");
      readiness[ref] = { missingProviders: [], hasRequirements: false };
      return readiness[ref];
    },
    async exportArchive() {
      calls.push("export");
      return new Blob([new Uint8Array([80, 75])]);
    },
    async importArchive() {
      calls.push("import");
      const ref = "imported@1.0.0";
      entries.push({
        name: "imported",
        version: "1.0.0",
        ref,
        manifest: { name: "imported", version: "1.0.0", primaryMeridian: "main", spiritSegment: "think" },
      });
      return { name: "imported", version: "1.0.0", ref };
    },
  };
  return client as unknown as Parameters<typeof BodyClientContext.Provider>[0]["value"] & {
    calls: string[];
  };
}

afterEach(() => cleanup());

describe("v2 web client 人体库页", () => {
  it("空态显示引导；有数据时渲染人体卡片与当前绑定状态", async () => {
    const client = makeStubClient([]);
    render(
      <StrictMode>
        <BodyClientContext.Provider value={client}>
          <BodyView />
        </BodyClientContext.Provider>
      </StrictMode>,
    );

    expect(await screen.findByText(/人体库为空/)).toBeTruthy();
    expect(screen.getByText(/未绑定人体/)).toBeTruthy();
  });

  it("从模板新建：填表后调用 createFromTemplate 并刷新列表", async () => {
    const client = makeStubClient([]);
    render(
      <BodyClientContext.Provider value={client}>
        <BodyView />
      </BodyClientContext.Provider>,
    );

    fireEvent.change(screen.getByLabelText("人体名"), { target: { value: "my-body" } });
    fireEvent.change(screen.getByLabelText("版本"), { target: { value: "2.0.0" } });
    fireEvent.click(screen.getByRole("button", { name: "新建人体" }));

    await waitFor(() => expect(client.calls).toContain("create"));
    expect(await screen.findByText("my-body@2.0.0")).toBeTruthy();
  });

  it("绑定：点击卡片按钮后出现绑定成功提示，当前绑定更新", async () => {
    const client = makeStubClient([
      {
        name: "writer",
        version: "1.0.0",
        ref: "writer@1.0.0",
        manifest: { name: "writer", version: "1.0.0", primaryMeridian: "main", spiritSegment: "think" },
      },
    ]);
    render(
      <BodyClientContext.Provider value={client}>
        <BodyView />
      </BodyClientContext.Provider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "绑定到工作区" }));

    await waitFor(() => expect(client.calls).toContain("bind"));
    expect(await screen.findByText(/已绑定 writer@1.0.0/)).toBeTruthy();
    expect(await screen.findByText("writer@1.0.0（当前绑定）")).toBeTruthy();
  });

  it("凭证检查结果渲染在卡片内", async () => {
    const client = makeStubClient([
      {
        name: "writer",
        version: "1.0.0",
        ref: "writer@1.0.0",
        manifest: { name: "writer", version: "1.0.0", primaryMeridian: "main", spiritSegment: "think" },
      },
    ]);
    render(
      <BodyClientContext.Provider value={client}>
        <BodyView />
      </BodyClientContext.Provider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "检查凭证" }));
    expect(await screen.findByText("凭证齐全")).toBeTruthy();
  });

  it("导入入口存在且是 file 控件（向导由系统文件选择器承接）", () => {
    const client = makeStubClient([]);
    render(
      <BodyClientContext.Provider value={client}>
        <BodyView />
      </BodyClientContext.Provider>,
    );
    const input = screen.getByLabelText(/导入 \.warpbody/) as HTMLInputElement;
    expect(input.type).toBe("file");
    expect(input.accept).toContain("application/zip");
  });

  it("服务端错误显示在通知区，不静默吞掉", async () => {
    const failing = {
      async listBodies() {
        throw new Error("人体库读取失败");
      },
      async currentBinding() {
        return { body: null };
      },
    } as unknown as Parameters<typeof BodyClientContext.Provider>[0]["value"];
    render(
      <BodyClientContext.Provider value={failing}>
        <BodyView />
      </BodyClientContext.Provider>,
    );
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.getByText("人体库读取失败")).toBeTruthy();
  });
});
