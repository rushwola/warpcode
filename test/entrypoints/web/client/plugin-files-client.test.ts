/**
 * PluginFilesClient 传输类单测（node 环境，假 fetch 注入，零 DOM 零真 socket）。
 *
 * 覆盖：七路由的 URL/方法/body 组装与分段编码、错误信封 name 重建、
 * 成功响应形状窄化、clientArtifactUrl 纯 URL 构造，以及与 carrier 同型的
 * 浏览器 fetch 品牌检查事故防线（undici 不做品牌检查，只能靠模拟单测）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PluginFilesClient,
  type PluginFileNode,
} from "../../../../src/entrypoints/web/client/lib/plugin-files-client.js";

const BASE = "http://127.0.0.1:4317";

interface FetchCall {
  input: unknown;
  init?: RequestInit;
}

/** 造最小 Response 形状：本模块只消费 status 与 json()。 */
function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    async json() {
      return body;
    },
  } as unknown as Response;
}

/** 装一个记录全部调用的假 fetch；响应可以是固定值或按调用次序的队列。 */
function fakeFetch(responses: Response | Response[]) {
  const calls: FetchCall[] = [];
  const queue = Array.isArray(responses) ? responses : [responses];
  const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
    calls.push({ input, init });
    return queue.shift() ?? jsonResponse(200, {});
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

const SAMPLE_NODES: PluginFileNode[] = [
  { path: "client/", type: "directory", bytes: 0, mtimeMs: 0 },
  { path: "index.ts", type: "file", bytes: 12, mtimeMs: 1000 },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("v2 web client PluginFilesClient：七路由请求组装", () => {
  it("listFiles 走查询参数形态的 GET 并解包 files 数组", async () => {
    const { fetchImpl, calls } = fakeFetch(
      jsonResponse(200, { plugin: "demo", files: SAMPLE_NODES }),
    );
    const client = new PluginFilesClient(BASE, { fetchImpl });

    const files = await client.listFiles("demo");

    expect(files).toEqual(SAMPLE_NODES);
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe(`${BASE}/api/plugin-files?plugin=demo`);
    expect(calls[0].init?.method).toBe("GET");
  });

  it("readFile 对带子目录的 rel 分段编码，目录分隔符保持字面量", async () => {
    const { fetchImpl, calls } = fakeFetch(
      jsonResponse(200, { path: "client/index.tsx", content: "export {};", mtimeMs: 7 }),
    );
    const client = new PluginFilesClient(BASE, { fetchImpl });

    const file = await client.readFile("demo", "client/index.tsx");
    expect(file.content).toBe("export {};");
    // split 后逐段编码再以 / 拼回：分隔符必须保留，服务端才能按段 decode + 路径锁定。
    expect(calls[0].input).toBe(`${BASE}/api/plugin-files/demo/client/index.tsx`);
  });

  it("writeFile 发 PUT 且 body 固定为 {content} 信封，特殊字符逐段编码", async () => {
    const { fetchImpl, calls } = fakeFetch(
      jsonResponse(200, { path: "a b/中文.ts", bytes: 5 }),
    );
    const client = new PluginFilesClient(BASE, { fetchImpl });

    const result = await client.writeFile("demo", "a b/中文.ts", "const x = 1;");
    expect(result.bytes).toBe(5);
    expect(calls[0].input).toBe(`${BASE}/api/plugin-files/demo/a%20b/%E4%B8%AD%E6%96%87.ts`);
    expect(calls[0].init).toMatchObject({
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "const x = 1;" }),
    });
  });

  it("deleteFile 发 DELETE 并窄化 {ok:true}", async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(200, { ok: true }));
    const client = new PluginFilesClient(BASE, { fetchImpl });

    await expect(client.deleteFile("demo", "styles.css")).resolves.toEqual({ ok: true });
    expect(calls[0].input).toBe(`${BASE}/api/plugin-files/demo/styles.css`);
    expect(calls[0].init?.method).toBe("DELETE");
  });

  it("scaffold 向 /api/plugins 发 POST，201 回程按 ScaffoldResult 窄化", async () => {
    const scaffoldBody = {
      name: "new-part",
      template: "needle-client",
      files: ["plugin.json", "index.ts"],
      assemblyAppended: true,
    };
    const { fetchImpl, calls } = fakeFetch(jsonResponse(201, scaffoldBody));
    const client = new PluginFilesClient(BASE, { fetchImpl });

    const result = await client.scaffold("new-part", "needle-client");
    expect(result).toEqual(scaffoldBody);
    expect(calls[0].input).toBe(`${BASE}/api/plugins`);
    expect(calls[0].init).toMatchObject({
      method: "POST",
      body: JSON.stringify({ name: "new-part", template: "needle-client" }),
    });
  });

  it("removePlugin 发整插件删除路由，尾斜杠在构造期归一", async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(200, { ok: true }));
    const client = new PluginFilesClient(`${BASE}/`, { fetchImpl });

    await expect(client.removePlugin("old-part")).resolves.toEqual({ ok: true });
    expect(calls[0].input).toBe(`${BASE}/api/plugins/old-part`);
    expect(calls[0].init?.method).toBe("DELETE");
  });

  it("clientArtifactUrl 是纯 URL 构造：hash 缺省无查询串，提供时挂 ?hash=", () => {
    const client = new PluginFilesClient(BASE);
    expect(client.clientArtifactUrl("demo")).toBe(
      `${BASE}/api/plugin-artifacts/demo/client`,
    );
    expect(client.clientArtifactUrl("demo", "abc123")).toBe(
      `${BASE}/api/plugin-artifacts/demo/client?hash=abc123`,
    );
    // 纯函数：一次 fetch 都不该发生。
  });

  it("listAssembly 向 /api/plugins 发 GET 并逐条窄化名目", async () => {
    const body = {
      plugins: [
        { ref: "builtin:base", kind: "builtin", name: "base", enabled: true },
        { ref: "file:demo", kind: "file", name: "demo", enabled: false },
      ],
    };
    const { fetchImpl, calls } = fakeFetch(jsonResponse(200, body));
    const client = new PluginFilesClient(BASE, { fetchImpl });

    const entries = await client.listAssembly();
    expect(entries).toEqual(body.plugins);
    expect(calls[0].input).toBe(`${BASE}/api/plugins`);
    expect(calls[0].init?.method).toBe("GET");
  });

  it("listEffectiveAssembly 带 effective=1 查询并透传 implicit 标记", async () => {
    const body = {
      plugins: [
        // 隐式默认件：implicit 透传为 true。
        { ref: "builtin:base", kind: "builtin", name: "base", enabled: true, implicit: true },
        // 显式清单条目：字段缺省时视图对象也不带 implicit，形状保持干净。
        { ref: "file:demo", kind: "file", name: "demo", enabled: true },
        // 防御：服务端若误给 false，客户端归一为缺省而非透传 false。
        { ref: "builtin:core-zang", kind: "builtin", name: "core-zang", enabled: true, implicit: false },
      ],
    };
    const { fetchImpl, calls } = fakeFetch(jsonResponse(200, body));
    const client = new PluginFilesClient(BASE, { fetchImpl });

    const entries = await client.listEffectiveAssembly();
    expect(calls[0].input).toBe(`${BASE}/api/plugins?effective=1`);
    expect(calls[0].init?.method).toBe("GET");
    expect(entries).toEqual([
      { ref: "builtin:base", kind: "builtin", name: "base", enabled: true, implicit: true },
      { ref: "file:demo", kind: "file", name: "demo", enabled: true },
      { ref: "builtin:core-zang", kind: "builtin", name: "core-zang", enabled: true },
    ]);
  });
});

describe("v2 web client PluginFilesClient：错误与坏响应", () => {
  it("错误响应按 {error:{name,message}} 信封重建 Error 并保留 name", async () => {
    const cases: Array<{ status: number; name: string; message: string }> = [
      { status: 404, name: "PluginNotFoundError", message: "插件不存在" },
      { status: 409, name: "PluginStateError", message: "仍处于挂载态" },
      { status: 413, name: "PluginPayloadTooLargeError", message: "超过 1MiB" },
      { status: 403, name: "PathEscapeError", message: "路径穿越" },
    ];
    for (const expected of cases) {
      const { fetchImpl } = fakeFetch(
        jsonResponse(expected.status, {
          error: { name: expected.name, message: expected.message },
        }),
      );
      const client = new PluginFilesClient(BASE, { fetchImpl });
      await expect(client.listFiles("demo")).rejects.toMatchObject({
        name: expected.name,
        message: expected.message,
      });
    }
  });

  it("非 JSON 错误页退化为 HTTP 状态码文案，不外泄响应体", async () => {
    const bad = {
      status: 500,
      async json() {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    } as unknown as Response;
    const { fetchImpl } = fakeFetch(bad);
    const client = new PluginFilesClient(BASE, { fetchImpl });

    await expect(client.listFiles("demo")).rejects.toMatchObject({
      name: "Error",
      message: "HTTP 500",
    });
  });

  it("成功响应形状非法时主动抛错，不让坏数据进文件树", async () => {
    const badCases: Array<{ label: string; body: unknown; call: (c: PluginFilesClient) => Promise<unknown> }> = [
      {
        label: "列表缺 files 数组",
        body: { plugin: "demo" },
        call: (c) => c.listFiles("demo"),
      },
      {
        label: "节点字段类型不符",
        body: { files: [{ path: "x.ts", type: "file", bytes: "1" }] },
        call: (c) => c.listFiles("demo"),
      },
      {
        label: "文件回程缺 content",
        body: { path: "x.ts", mtimeMs: 1 },
        call: (c) => c.readFile("demo", "x.ts"),
      },
      {
        label: "删除回程缺 ok:true",
        body: { ok: false },
        call: (c) => c.deleteFile("demo", "x.ts"),
      },
      {
        label: "脚手架回程缺 assemblyAppended",
        body: { name: "p", template: "needle", files: [] },
        call: (c) => c.scaffold("p", "needle"),
      },
      {
        label: "名录缺 plugins 数组",
        body: {},
        call: (c) => c.listAssembly(),
      },
      {
        label: "名录条目 kind 非法",
        body: { plugins: [{ ref: "file:x", kind: "remote", name: "x", enabled: true }] },
        call: (c) => c.listAssembly(),
      },
      {
        label: "名录条目 enabled 不是布尔",
        body: { plugins: [{ ref: "file:x", kind: "file", name: "x", enabled: "yes" }] },
        call: (c) => c.listAssembly(),
      },
    ];
    for (const bad of badCases) {
      const { fetchImpl } = fakeFetch(jsonResponse(200, bad.body));
      const client = new PluginFilesClient(BASE, { fetchImpl });
      await expect(bad.call(client), bad.label).rejects.toThrow(/响应形状非法/);
    }
  });
});

describe("v2 web client PluginFilesClient：fetch 接收器绑定", () => {
  it("默认 fetch 经 globalThis 成员调用，通过浏览器 Window 品牌检查", async () => {
    // 复刻 Chrome：原生 fetch 只接受 Window 作为 this，脱离窗口的裸引用调用即抛错。
    const brandCheckedFetch = vi.fn(function (this: unknown) {
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      return Promise.resolve(
        jsonResponse(200, { plugin: "demo", files: [] }),
      );
    });
    vi.stubGlobal("fetch", brandCheckedFetch);

    // 不传 fetchImpl：走 globalThis.fetch 箭头包裹路径，构造与调用都不应触发品牌错误。
    const client = new PluginFilesClient(BASE);
    await expect(client.listFiles("demo")).resolves.toEqual([]);
    expect(brandCheckedFetch).toHaveBeenCalledTimes(1);
  });
});
