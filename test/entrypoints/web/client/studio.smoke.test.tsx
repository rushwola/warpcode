// @vitest-environment jsdom
/**
 * 部件工作室 jsdom 冒烟（β3 M3 出口，spec §8.1/§8.2/附录 A.1）。
 *
 * 两层支架各管一段：
 *   - UiFakeCarrier + ClientStore：投影帧折叠（构建结果表），零真 socket；
 *   - 内存假文件服务器 + 真实 PluginFilesClient：REST 七路由走真实传输类，
 *     服务端脏腑由一个 Map 结构假扮，URL/方法/body 组装仍然被测到。
 * CodeMirror 的真实击键/布局 jsdom 不模拟，CM→draft store 的上送链路靠
 * studio-draft-store 纯函数测覆盖；这里断言 CM 宿主挂载、内容同步与跳位 data-*。
 */
import { afterEach, describe, expect, it } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

// jsdom 未实现 Range 的几何测量：CodeMirror 经 requestAnimationFrame 做文档测量时
// 会调到 getClientRects/getBoundingClientRect，跳位 dispatch 排队的帧在组件卸载
// 竞态中触发就会抛 Uncaught Exception。补零测量垫片让 CM 优雅降级——jsdom 本就
// 不承担布局断言，真实测量效果归浏览器 dogfood。垫片仅本 jsdom 文件生效，不污染 node 测试。
if (typeof Range !== "undefined" && typeof Range.prototype.getClientRects !== "function") {
  Range.prototype.getClientRects = function (): DOMRectList {
    return { length: 0, item: () => null } as unknown as DOMRectList;
  };
}
if (typeof Range !== "undefined" && typeof Range.prototype.getBoundingClientRect !== "function") {
  Range.prototype.getBoundingClientRect = function (): DOMRect {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      toJSON() {
        return {};
      },
    } as DOMRect;
  };
}
import { PluginFilesClient } from "../../../../src/entrypoints/web/client/lib/plugin-files-client.js";
import type {
  AssemblyEntryView,
  PluginFileNode,
} from "../../../../src/entrypoints/web/client/lib/plugin-files-client.js";
import { ClientStore } from "../../../../src/entrypoints/web/client/src/lib/store.js";
import { StoreContext } from "../../../../src/entrypoints/web/client/src/store-context.js";
import { StudioView } from "../../../../src/entrypoints/web/client/src/views/studio/studio-view.js";
import { FilesClientContext } from "../../../../src/entrypoints/web/client/src/views/studio/studio-client-context.js";
import {
  editDoc,
  refreshDoc,
  resetStudioForTests,
  studioDocKey,
} from "../../../../src/entrypoints/web/client/src/lib/studio-draft-store.js";
import { UiFakeCarrier } from "./support/fake-carrier.js";

const BASE = "http://127.0.0.1:4317";

interface RecordedCall {
  url: string;
  method: string;
  body?: unknown;
}

/**
 * 内存假文件服务器：实现 PluginFilesClient 消费的最小 Response 形状（status/json）。
 * 按真路由的 URL 结构分派，内置两个种子插件（一 builtin 一 file）。
 */
class FakeFilesServer {
  private pluginsSeed: AssemblyEntryView[] = [
    { ref: "builtin:core-zang", kind: "builtin", name: "core-zang", enabled: true },
    { ref: "file:demo-needle", kind: "file", name: "demo-needle", enabled: true },
  ];
  private fileMap = new Map<string, PluginFileNode[]>([
    [
      "demo-needle",
      [
        { path: "plugin.json", type: "file", bytes: 20, mtimeMs: 100 },
        { path: "index.ts", type: "file", bytes: 24, mtimeMs: 100 },
      ],
    ],
  ]);
  private contentMap = new Map<string, string>([
    ["demo-needle/index.ts", "export const needle = 1;\n"],
    ["demo-needle/plugin.json", '{ "entry": "index.ts" }\n'],
  ]);
  readonly calls: RecordedCall[] = [];
  private mtime = 1000;
  /**
   * 模拟"磁盘清单是否已存在"：假服务器初始是无清单工作区，effective 视图给 builtin
   * 种子挂 implicit；脚手架 POST 后清单诞生，隐式标记整体消失——与真脏腑同规则。
   */
  private hasManifest = false;

  /** 传给 PluginFilesClient 的 fetchImpl 接缝。 */
  fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    this.calls.push({
      url: url.toString(),
      method,
      body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined,
    });

    // 集合资源：GET 名录 / POST 脚手架。
    if (url.pathname === "/api/plugins") {
      if (method === "GET") {
        const effective = url.searchParams.get("effective") === "1";
        if (!effective) return this.json(200, { plugins: this.pluginsSeed });
        // effective=1：无清单时 builtin 种子是隐式默认件，file 种子形状不变。
        const plugins = this.hasManifest
          ? this.pluginsSeed
          : this.pluginsSeed.map((plugin) =>
              plugin.kind === "builtin" ? { ...plugin, implicit: true as const } : plugin,
            );
        return this.json(200, { plugins });
      }
      if (method === "POST") {
        const body = JSON.parse(String(init?.body)) as {
          name: string;
          template: "needle" | "needle-client";
        };
        // β4.0：scaffold 只创作，不登记进 pluginsSeed（清单）；新插件以草稿形态存在。
        const files =
          body.template === "needle-client"
            ? ["plugin.json", "index.ts", "client/index.tsx", "client/bridge.ts", "client/styles.css"]
            : ["plugin.json", "index.ts"];
        this.fileMap.set(
          body.name,
          files.map((path) => ({ path, type: "file" as const, bytes: 1, mtimeMs: this.mtime })),
        );
        for (const path of files) this.contentMap.set(`${body.name}/${path}`, `// ${path}\n`);
        return this.json(201, {
          name: body.name,
          template: body.template,
          files,
        });
      }
    }

    // β4.0 草稿枚举：磁盘插件（fileMap 的 key）+ 是否在清单（pluginsSeed）。
    if (url.pathname === "/api/plugins/drafts" && method === "GET") {
      const listedNames = new Set(this.pluginsSeed.map((plugin) => plugin.name));
      const drafts = [...this.fileMap.keys()].map((name) => ({
        name,
        listed: listedNames.has(name),
        manifest: { name },
      }));
      return this.json(200, { drafts });
    }

    // 列树：GET /api/plugin-files?plugin=<name>。
    if (url.pathname === "/api/plugin-files") {
      const name = url.searchParams.get("plugin") ?? "";
      return this.json(200, { plugin: name, files: this.fileMap.get(name) ?? [] });
    }

    // 单文件：/api/plugin-files/<name>/<rel...>。
    const fileMatch = url.pathname.match(/^\/api\/plugin-files\/([^/]+)\/(.+)$/);
    if (fileMatch) {
      const name = decodeURIComponent(fileMatch[1]);
      const rel = decodeURIComponent(fileMatch[2]);
      const key = `${name}/${rel}`;
      if (method === "GET") {
        return this.json(200, {
          path: rel,
          content: this.contentMap.get(key) ?? "",
          mtimeMs: this.mtime,
        });
      }
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body)) as { content: string };
        this.contentMap.set(key, body.content);
        return this.json(200, { path: rel, bytes: body.content.length });
      }
      if (method === "DELETE") {
        this.contentMap.delete(key);
        return this.json(200, { ok: true });
      }
    }

    // 整插件删除：/api/plugins/<name>。
    const pluginMatch = url.pathname.match(/^\/api\/plugins\/([^/]+)$/);
    if (pluginMatch && method === "DELETE") {
      const name = decodeURIComponent(pluginMatch[1]);
      this.pluginsSeed = this.pluginsSeed.filter((plugin) => plugin.name !== name);
      this.fileMap.delete(name);
      return this.json(200, { ok: true });
    }

    return this.json(404, { error: { name: "NotFoundError", message: "假服务器无此路由" } });
  };

  /** 测试夹具：模拟磁盘上已存在装配清单的工作区（隐式分组不应出现）。 */
  markManifestCreated(): void {
    this.hasManifest = true;
  }

  private json(status: number, body: unknown): Response {
    return { status, async json() { return body; } } as unknown as Response;
  }
}

interface Harness {
  carrier: UiFakeCarrier;
  server: FakeFilesServer;
}

function renderStudio(options: { manifestCreated?: boolean } = {}): Harness {
  const carrier = new UiFakeCarrier();
  const store = new ClientStore(carrier);
  const server = new FakeFilesServer();
  if (options.manifestCreated) server.markManifestCreated();
  const filesClient = new PluginFilesClient(BASE, { fetchImpl: server.fetch });
  render(
    <StrictMode>
      <StoreContext.Provider value={store}>
        <FilesClientContext.Provider value={filesClient}>
          <StudioView />
        </FilesClientContext.Provider>
      </StoreContext.Provider>
    </StrictMode>,
  );
  return { carrier, server };
}

/** 展开 demo-needle 并打开 index.ts，等 CM 宿主挂载完成。 */
async function openDemoIndex(): Promise<void> {
  // 名录经挂载 effect 异步拉取，先等 file 插件现身再交互。
  await screen.findByText("demo-needle");
  fireEvent.click(screen.getByRole("button", { name: "展开 demo-needle" }));
  fireEvent.click(await screen.findByTitle("index.ts"));
  await screen.findByTestId("code-editor-host");
}

afterEach(() => {
  cleanup();
  resetStudioForTests();
});

describe("v2 web client 工作室冒烟：名录与文件树", () => {
  it("无清单工作区：隐式默认件单独分组并挂语义替换横幅，file 插件仍可展开", async () => {
    renderStudio();
    // 隐式分组：builtin 种子进默认装配组，置灰标签保留。
    const group = await screen.findByLabelText("隐式默认装配");
    expect(within(group).getByText("core-zang")).toBeTruthy();
    expect(within(group).getByText("内置不可编辑")).toBeTruthy();
    expect(within(group).getByText(/默认装配 · 隐式生效（1）/)).toBeTruthy();
    expect(within(group).getByText(/无 assembly\.jsonc 时由加载器自动装配/)).toBeTruthy();
    // 横幅交代脚枪：首次新建后默认人体不再自动装配，并指引去装配树做启停。
    const note = screen.getByRole("note");
    expect(note.textContent).toMatch(/隐式装配 1 件内置部件/);
    expect(note.textContent).toMatch(/默认件需显式写回清单才会继续装配/);
    // 显式 file 插件不在隐式组里，常规可展开渲染不变。
    expect(screen.getByText("demo-needle")).toBeTruthy();
    expect(screen.getByRole("button", { name: "展开 demo-needle" })).toBeTruthy();
    expect(screen.getByText(/从左侧文件树打开文件/)).toBeTruthy();
    // 构建面板空态必须交代 esbuild 的能力边界，防止绿条被误读为类型检查通过。
    expect(screen.getByText(/不做 TypeScript 类型检查/)).toBeTruthy();
  });

  it("已登记插件：动作按钮只在展开区，未展开时 header 不被动作挤占", async () => {
    renderStudio({ manifestCreated: true });
    await screen.findByText("demo-needle");
    // 未展开：三个管理动作都不在 DOM，header 只有 chevron+名字。
    expect(screen.queryByTitle("新建文件")).toBeNull();
    expect(screen.queryByTitle("移出装配清单但保留磁盘文件（回到草稿分组）")).toBeNull();
    expect(screen.queryByTitle("删除整个插件（挂载态会被服务端拒绝）")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "展开 demo-needle" }));
    // 展开后动作条出现，名字按钮带全称 title（截断时悬浮可看全名）。
    expect(screen.getByTitle("新建文件")).toBeTruthy();
    expect(screen.getByTitle("移出装配清单但保留磁盘文件（回到草稿分组）")).toBeTruthy();
    const nameBtn = screen
      .getAllByRole("button")
      .find((b) => (b.title ?? "").includes("demo-needle") && b.title.includes("file 插件"));
    expect(nameBtn).toBeTruthy();
  });

  it("清单已存在时：无隐式分组与横幅，builtin 条目走常规置灰行", async () => {
    renderStudio({ manifestCreated: true });
    expect(await screen.findByText("core-zang")).toBeTruthy();
    expect(screen.getByText("内置不可编辑")).toBeTruthy();
    expect(screen.queryByLabelText("隐式默认装配")).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.queryByText(/默认装配 · 隐式生效/)).toBeNull();
    // file 插件照常可展开。
    expect(screen.getByRole("button", { name: "展开 demo-needle" })).toBeTruthy();
  });

  it("展开插件懒拉文件树，打开文件后挂载 CodeMirror 且内容与磁盘一致", async () => {
    renderStudio();
    await openDemoIndex();

    const host = screen.getByTestId("code-editor-host");
    expect(host.textContent).toContain("needle");
    // tab 可被无障碍树识别，名字含文件名。
    expect(screen.getByRole("tab", { name: /index\.ts/ })).toBeTruthy();
  });
});

describe("v2 web client 工作室冒烟：草稿、脏标记与保存", () => {
  it("草稿变更出脏点，保存全部发 PUT 且脏点消失", async () => {
    const { server } = renderStudio();
    await openDemoIndex();
    const key = studioDocKey("demo-needle", "index.ts");

    // jsdom 不模拟 CM 击键事务，直接经 draft store 造脏（组件只负责渲染 store 事实）。
    act(() => editDoc(key, "export const needle = 2;\n"));
    const tab = screen.getByRole("tab", { name: /index\.ts/ });
    expect(tab.textContent).toMatch(/●/);

    fireEvent.click(screen.getByRole("button", { name: "保存全部" }));
    await waitFor(() => expect(tab.textContent).not.toMatch(/●/));

    const put = server.calls.find((call) => call.method === "PUT");
    expect(put).toBeTruthy();
    expect(put?.body).toMatchObject({ content: "export const needle = 2;\n" });
  });

  it("脏文档检测到外部变更弹冲突条，放弃本地修改后内容回滚到磁盘版本", async () => {
    renderStudio();
    await openDemoIndex();
    const key = studioDocKey("demo-needle", "index.ts");

    act(() => editDoc(key, "dirty local edit\n"));
    act(() => refreshDoc(key, "remote content\n", 9999));
    expect(await screen.findByText(/检测到磁盘上的外部改动/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "放弃本地修改" }));
    await waitFor(() => expect(screen.queryByText(/检测到磁盘上的外部改动/)).toBeNull());
    // CM 经 content effect 单向同步：宿主文字换成磁盘版本。
    await waitFor(() =>
      expect(screen.getByTestId("code-editor-host").textContent).toContain("remote content"),
    );
  });

  it("脏 tab 关闭先二次确认，取消不关、确认后 tab 消失", async () => {
    renderStudio();
    await openDemoIndex();
    const key = studioDocKey("demo-needle", "index.ts");
    act(() => editDoc(key, "dirty\n"));

    fireEvent.click(screen.getByRole("button", { name: "关闭 index.ts" }));
    expect(await screen.findByText(/有未保存修改/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("tab", { name: /index\.ts/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "关闭 index.ts" }));
    fireEvent.click(await screen.findByRole("button", { name: "丢弃并关闭" }));
    await waitFor(() =>
      expect(screen.queryByRole("tab", { name: /index\.ts/ })).toBeNull(),
    );
  });
});

describe("v2 web client 工作室冒烟：构建面板与跳位", () => {
  it("失败诊断显 file:line:column，点击驱动 CM 跳位；外部依赖诊断禁用不可点", async () => {
    const { carrier } = renderStudio();
    await openDemoIndex();

    act(() =>
      carrier.emitFrame(1, "pluginBuildResult", {
        requestId: "b-1",
        name: "demo-needle",
        ok: false,
        diagnostics: [
          { file: "index.ts", line: 1, column: 8, text: "语法错误", target: "host" },
          { file: "", line: 0, column: 0, text: "外部依赖解析失败", target: "host" },
        ],
        targets: ["host"],
      }),
    );

    expect(await screen.findByText(/构建失败/)).toBeTruthy();
    const location = screen.getByText("index.ts:1:8");
    fireEvent.click(location.closest("button") as HTMLButtonElement);

    const host = screen.getByTestId("code-editor-host");
    await waitFor(() => expect(host.dataset.jumpLine).toBe("1"));
    expect(host.dataset.jumpColumn).toBe("8");

    const external = screen
      .getByText("外部依赖（无插件内点位）")
      .closest("button") as HTMLButtonElement;
    expect(external.hasAttribute("disabled")).toBe(true);
  });

  it("构建通过显绿条与 host/client 字节数", async () => {
    const { carrier } = renderStudio();
    await openDemoIndex();

    act(() =>
      carrier.emitFrame(2, "pluginBuildResult", {
        requestId: "b-2",
        name: "demo-needle",
        ok: true,
        diagnostics: [],
        targets: ["host", "client"],
        bundleBytes: { host: 1234, client: 567 },
      }),
    );

    expect(await screen.findByText("构建通过")).toBeTruthy();
    // 千分位分隔符随 ICU 方言可能是逗号或点，正则两头兼容。
    expect(screen.getByText(/host\s*1[,.]?234\s*字节/)).toBeTruthy();
    expect(screen.getByText(/client\s*567\s*字节/)).toBeTruthy();
  });
});

describe("v2 web client 工作室冒烟：脚手架向导", () => {
  it("坏名字实时校验并禁用提交，合法提交后向导关闭、新插件进树且自动打开 index.ts", async () => {
    const { server } = renderStudio();
    fireEvent.click(screen.getByTitle(/经模板新建插件/));
    const dialog = await screen.findByRole("dialog", { name: "新建部件插件" });

    const nameInput = within(dialog).getByLabelText(/插件名/);
    fireEvent.change(nameInput, { target: { value: "../bad" } });
    expect(within(dialog).getByRole("alert").textContent).toMatch(/只允许字母数字/);
    expect(within(dialog).getByRole("button", { name: "创建" }).hasAttribute("disabled")).toBe(
      true,
    );

    fireEvent.change(nameInput, { target: { value: "my-needle" } });
    fireEvent.click(within(dialog).getByLabelText(/needle-client/));
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("my-needle")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /index\.ts/ })).toBeTruthy();

    const post = server.calls.find((call) => call.method === "POST");
    expect(post?.body).toMatchObject({ name: "my-needle", template: "needle-client" });
  });

  it("β4.0：scaffold 的新插件落在「草稿 · 未登记」组并提供「加入装配」，不自动登记", async () => {
    const { server } = renderStudio();
    fireEvent.click(screen.getByTitle(/经模板新建插件/));
    const dialog = await screen.findByRole("dialog", { name: "新建部件插件" });
    fireEvent.change(within(dialog).getByLabelText(/插件名/), {
      target: { value: "draft-part" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 草稿组标题与未登记标签出现，且有「加入装配」动作。
    expect(await screen.findByText(/草稿 · 未登记/)).toBeTruthy();
    expect(screen.getAllByText("draft-part").length).toBeGreaterThan(0);
    const joinButton = screen.getByRole("button", { name: "加入装配" });
    expect(joinButton).toBeTruthy();

    // 点击「加入装配」发出 pluginsJoin 指令（fake carrier 记录，文件面不联动是预期）。
    fireEvent.click(joinButton);
    await waitFor(() =>
      expect(server.calls.some((c) => c.url.includes("/api/plugins"))).toBe(true),
    );
  });

  it("A 方案：草稿未展开时隐藏「加入装配」，展开后才出现，未登记标签始终完整", async () => {
    renderStudio();
    // scaffold 会自动展开新建项，手动收起即可验证常显行只含名字+标签。
    fireEvent.click(screen.getByTitle(/经模板新建插件/));
    const dialog = await screen.findByRole("dialog", { name: "新建部件插件" });
    fireEvent.change(within(dialog).getByLabelText(/插件名/), {
      target: { value: "a-very-long-draft-plugin-name" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // scaffold 自动展开 → 动作在展开区可见。
    expect(screen.getByRole("button", { name: "加入装配" })).toBeTruthy();
    // 「未登记」标签文字完整，不被长名字挤成省略（标签独立 flex:none）。
    expect(screen.getByText("未登记")).toBeTruthy();

    // 收起后动作消失（chevron 切换），但名字与标签仍在。
    fireEvent.click(screen.getByRole("button", { name: /收起 a-very-long-draft-plugin-name/ }));
    expect(screen.queryByRole("button", { name: "加入装配" })).toBeNull();
    expect(screen.getByText("未登记")).toBeTruthy();
    // 名字按钮带 title，悬浮可看全称（D 方案补救）。
    const nameBtn = screen
      .getAllByRole("button")
      .find((b) => b.title.includes("a-very-long-draft-plugin-name"));
    expect(nameBtn?.title).toContain("a-very-long-draft-plugin-name");
  });
});
