/**
 * 插件文件面七路由集成测试（β3 M2）。
 *
 * 走真 createV2Runtime + 真 createWebServer（port 0），不替任何文件面部件——
 * 路由的外层围栏与 pluginWorkspace 脏腑的内层锁定在同一进程里接受端到端检验。
 * 分工：纯路径穿越矩阵在 plugin-paths.test.ts、脏腑 CRUD 在 workspace.test.ts，
 * 这里只锁 HTTP 语义——状态码映射、错误体形状、Origin/Host 围栏、CSP 头与 WS 信任流。
 *
 * 两个协议限制决定本文件的工具选择：
 * 1. fetch 把 Host/Origin 列为禁改头，围栏用例必须走原始 http.request；
 * 2. 脚手架模板的 client 半 import react，临时工作区没有 node_modules，
 *    构建成功用例先经 PUT 把入口换成无第三方依赖的自包含模块（本身也是工作室主路径）。
 */
import { describe, expect, it } from "vitest";
import { request as httpRequest, type IncomingMessage } from "node:http";
import {
  openCollector,
  postCommand,
  startWebHarness,
  type WebHarness,
} from "../support/web-harness.js";

/**
 * 与生产路由逐字一致的 CSP 断言锚点（规格 §7.3 + HTML 外壳偏差）。
 * frame-ancestors 按实际端口生成 loopback 三形态：'none' 会连自己的 iframe 一起拒绝。
 */
function expectedArtifactCsp(port: number): string {
  return (
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; " +
    "img-src data:; font-src data:; connect-src 'none'; frame-ancestors " +
    `http://127.0.0.1:${port} http://localhost:${port} http://[::1]:${port}`
  );
}

interface RawResponse {
  status: number;
  headers: IncomingMessage["headers"];
  body: string;
}

/**
 * 原始 HTTP 请求：唯一能自定义 Host/Origin 头的路径（fetch 两者都是禁改头）。
 * 不传 Host 时由 Node 按 port 自动生成合法 loopback 值。
 */
function rawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        port,
        host: "127.0.0.1",
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** 解析错误响应体并做最小形状断言，返回 name/message 供逐条核对。 */
function expectErrorEnvelope(res: RawResponse): { name: string; message: string } {
  const parsed = JSON.parse(res.body) as { error: { name: string; message: string } };
  expect(parsed.error).toBeTypeOf("object");
  expect(typeof parsed.error.name).toBe("string");
  expect(typeof parsed.error.message).toBe("string");
  return parsed.error;
}

/**
 * 经文件面脚手架一个插件，断言 201 与回程形状。
 * β4.0 起 scaffold 只创作不登记；本 helper 紧随其后发 pluginsJoin，复刻旧测试
 * "创建即进名录"的组合前置，聚焦文件面 HTTP 语义的用例无需逐个改。分离语义有专项测试。
 */
async function scaffold(
  harness: WebHarness,
  name: string,
  template: "needle" | "needle-client",
): Promise<{ name: string; template: string; files: string[] }> {
  const res = await fetch(`${harness.baseUrl}/api/plugins`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, template }),
  });
  expect(res.status).toBe(201);
  const created = (await res.json()) as {
    name: string;
    template: string;
    files: string[];
  };
  const joinRes = await postCommand(harness.baseUrl, { kind: "pluginsJoin", name });
  expect(joinRes.status).toBe(202);
  return created;
}

describe("β3 插件文件面：脚手架 POST /api/plugins", () => {
  it("needle 脚手架 201：纯创作落盘、不登记清单（β4.0），列树随即可见", async () => {
    const harness = await startWebHarness();
    try {
      const result = await scaffold(harness, "needle-one", "needle");
      expect(result.name).toBe("needle-one");
      expect(result.template).toBe("needle");
      expect(result.files).toContain("plugin.json");
      expect(result.files).toContain("index.ts");

      const list = await fetch(
        `${harness.baseUrl}/api/plugin-files?plugin=needle-one`,
      );
      expect(list.status).toBe(200);
      const tree = (await list.json()) as {
        plugin: string;
        files: Array<{ path: string; type: "file" | "directory" }>;
      };
      expect(tree.plugin).toBe("needle-one");
      expect(tree.files.map((node) => node.path)).toContain("plugin.json");
    } finally {
      await harness.cleanup();
    }
  });

  it("冲突/形状矩阵：重名 409、坏名字与坏模板 400，错误体不泄漏磁盘绝对路径", async () => {
    const harness = await startWebHarness();
    try {
      await scaffold(harness, "needle-dup", "needle");

      const duplicate = await fetch(`${harness.baseUrl}/api/plugins`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "needle-dup", template: "needle" }),
      });
      expect(duplicate.status).toBe(409);
      expect(
        expectErrorEnvelope({
          status: duplicate.status,
          headers: {},
          body: await duplicate.text(),
        }).name,
      ).toBe("PluginExistsError");

      const badName = await fetch(`${harness.baseUrl}/api/plugins`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "../escape", template: "needle" }),
      });
      expect(badName.status).toBe(400);
      const badNameError = expectErrorEnvelope({
        status: badName.status,
        headers: {},
        body: await badName.text(),
      });
      expect(badNameError.name).toBe("PluginFileShapeError");

      const badTemplate = await fetch(`${harness.baseUrl}/api/plugins`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "needle-x", template: "no-such-template" }),
      });
      expect(badTemplate.status).toBe(400);
      expect(
        expectErrorEnvelope({
          status: badTemplate.status,
          headers: {},
          body: await badTemplate.text(),
        }).name,
      ).toBe("PluginFileShapeError");

      const empty = await rawRequest(harness.port, {
        method: "POST",
        path: "/api/plugins",
        headers: { "Content-Type": "application/json" },
        body: "",
      });
      expect(empty.status).toBe(400);
      expect(expectErrorEnvelope(empty).name).toBe("PluginFileShapeError");

      const invalidJson = await rawRequest(harness.port, {
        method: "POST",
        path: "/api/plugins",
        headers: { "Content-Type": "application/json" },
        body: "{broken",
      });
      expect(invalidJson.status).toBe(400);
      // 任何错误体都不得回显工作区绝对路径与堆栈帧。
      expect(invalidJson.body).not.toContain(harness.tmp.dir);
      expect(invalidJson.body).not.toContain("at ");
    } finally {
      await harness.cleanup();
    }
  });

  it("请求体超 1MiB：干净 413 而非连接重置，错误名即文件面负载错误", async () => {
    const harness = await startWebHarness();
    try {
      const oversized = JSON.stringify({
        name: "needle-big",
        template: "needle",
        // 用填充字段撑过文件面独立上限（1MiB），与指令通道的 1MB 是两个常量。
        padding: "x".repeat(1024 * 1024 + 64),
      });
      const res = await rawRequest(harness.port, {
        method: "POST",
        path: "/api/plugins",
        headers: { "Content-Type": "application/json" },
        body: oversized,
      });
      expect(res.status).toBe(413);
      expect(expectErrorEnvelope(res).name).toBe("PluginPayloadTooLargeError");
    } finally {
      await harness.cleanup();
    }
  });

  it("方法围栏：集合资源只接受 GET/POST，PUT 回 405", async () => {
    const harness = await startWebHarness();
    try {
      // 偏差 5 后 GET 是装配名录读（200），方法围栏改用不支持的 PUT 验证。
      const res = await rawRequest(harness.port, {
        method: "PUT",
        path: "/api/plugins",
        body: "{}",
      });
      expect(res.status).toBe(405);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("β3 插件文件面：GET /api/plugins?effective=1 有效装配", () => {
  it("无清单：裸名录为空，effective 回七件默认人体且全标 implicit", async () => {
    const harness = await startWebHarness();
    try {
      const bare = await fetch(`${harness.baseUrl}/api/plugins`);
      expect(bare.status).toBe(200);
      expect((await bare.json()).plugins).toEqual([]);

      const res = await fetch(`${harness.baseUrl}/api/plugins?effective=1`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        plugins: Array<{ ref: string; kind: string; implicit?: boolean }>;
      };
      expect(body.plugins).toHaveLength(7);
      expect(body.plugins.every((entry) => entry.implicit === true)).toBe(true);
      expect(body.plugins[0]).toMatchObject({
        ref: "builtin:core-zang",
        kind: "builtin",
      });
      // 裸形状向后兼容：不带参数的响应里没有任何 implicit 字段。
      const bareBody = (await (await fetch(`${harness.baseUrl}/api/plugins`)).json()) as {
        plugins: unknown[];
      };
      expect(bareBody.plugins).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });

  it("脚手架落盘清单后：effective 与裸名录同形，implicit 标记整体消失", async () => {
    const harness = await startWebHarness();
    try {
      await scaffold(harness, "effective-needle", "needle");

      for (const query of ["", "?effective=1"]) {
        const res = await fetch(`${harness.baseUrl}/api/plugins${query}`);
        const body = (await res.json()) as {
          plugins: Array<{ ref: string; implicit?: boolean }>;
        };
        expect(body.plugins).toHaveLength(1);
        expect(body.plugins[0].ref).toBe("file:effective-needle");
        expect(body.plugins[0].implicit).toBeUndefined();
      }
    } finally {
      await harness.cleanup();
    }
  });
});

describe("β3 插件文件面：列树/读/写/删", () => {
  it("列树：目录节点以 / 结尾；缺 query 参数 400；未知插件 404", async () => {
    const harness = await startWebHarness();
    try {
      await scaffold(harness, "tree-plugin", "needle-client");

      const ok = await fetch(`${harness.baseUrl}/api/plugin-files?plugin=tree-plugin`);
      expect(ok.status).toBe(200);
      const tree = (await ok.json()) as {
        files: Array<{ path: string; type: "file" | "directory"; bytes: number; mtimeMs: number }>;
      };
      const clientDir = tree.files.find((node) => node.path === "client/");
      expect(clientDir).toBeDefined();
      expect(clientDir?.type).toBe("directory");
      expect(clientDir?.bytes).toBe(0);
      expect(tree.files.map((node) => node.path)).toContain("client/index.tsx");

      const missingQuery = await fetch(`${harness.baseUrl}/api/plugin-files`);
      expect(missingQuery.status).toBe(400);

      const unknown = await fetch(`${harness.baseUrl}/api/plugin-files?plugin=ghost`);
      expect(unknown.status).toBe(404);
      expect(
        expectErrorEnvelope({
          status: unknown.status,
          headers: {},
          body: await unknown.text(),
        }).name,
      ).toBe("PluginNotFoundError");
    } finally {
      await harness.cleanup();
    }
  });

  it("读单文件 200 带 mtimeMs；未知文件 404", async () => {
    const harness = await startWebHarness();
    try {
      await scaffold(harness, "read-plugin", "needle");
      const res = await fetch(
        `${harness.baseUrl}/api/plugin-files/read-plugin/plugin.json`,
      );
      expect(res.status).toBe(200);
      const file = (await res.json()) as { path: string; content: string; mtimeMs: number };
      expect(file.path).toBe("plugin.json");
      expect(file.content).toContain('"name": "read-plugin"');
      expect(file.mtimeMs).toBeGreaterThan(0);

      const missing = await fetch(
        `${harness.baseUrl}/api/plugin-files/read-plugin/nope.ts`,
      );
      expect(missing.status).toBe(404);
    } finally {
      await harness.cleanup();
    }
  });

  it("写面：PUT 后回读一致；扩展名白名单/穿越/畸形编码/坏清单各归其位", async () => {
    const harness = await startWebHarness();
    try {
      await scaffold(harness, "write-plugin", "needle");

      const put = await fetch(
        `${harness.baseUrl}/api/plugin-files/write-plugin/notes.md`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "# 笔记\n" }),
        },
      );
      expect(put.status).toBe(200);
      const written = (await put.json()) as { path: string; bytes: number };
      expect(written.path).toBe("notes.md");
      expect(written.bytes).toBeGreaterThan(0);

      const readback = await fetch(
        `${harness.baseUrl}/api/plugin-files/write-plugin/notes.md`,
      );
      const readbackBody = (await readback.json()) as { content: string };
      expect(readbackBody.content).toBe("# 笔记\n");

      // 扩展名白名单：.exe 不允许落盘，按穿越类 403。
      const badExt = await rawRequest(harness.port, {
        method: "PUT",
        path: "/api/plugin-files/write-plugin/evil.exe",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "x" }),
      });
      expect(badExt.status).toBe(403);
      expect(expectErrorEnvelope(badExt).name).toBe("PathEscapeError");

      // 编码后的父目录片段：decode 成功但在内层段级校验被拦，403 而非 404/500。
      const traversal = await rawRequest(harness.port, {
        method: "PUT",
        path: "/api/plugin-files/write-plugin/..%2f..%2fescape.ts",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "x" }),
      });
      expect(traversal.status).toBe(403);
      expect(expectErrorEnvelope(traversal).name).toBe("PathEscapeError");

      // 畸形百分号编码：路由外层 decode 即拒，不进脏腑。
      const malformed = await rawRequest(harness.port, {
        method: "GET",
        path: "/api/plugin-files/write-plugin/bad%zz.ts",
      });
      expect(malformed.status).toBe(403);
      expect(expectErrorEnvelope(malformed).name).toBe("PathEscapeError");

      // plugin.json 专通道：坏清单拒绝落盘，400 形状错误。
      const badManifest = await fetch(
        `${harness.baseUrl}/api/plugin-files/write-plugin/plugin.json`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "{ 坏清单" }),
        },
      );
      expect(badManifest.status).toBe(400);
      expect(
        expectErrorEnvelope({
          status: badManifest.status,
          headers: {},
          body: await badManifest.text(),
        }).name,
      ).toBe("PluginFileShapeError");

      // 信封形状错误：body 不是 {content:string}。
      const wrongEnvelope = await rawRequest(harness.port, {
        method: "PUT",
        path: "/api/plugin-files/write-plugin/notes.md",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nope: 1 }),
      });
      expect(wrongEnvelope.status).toBe(400);
    } finally {
      await harness.cleanup();
    }
  });

  it("删单文件：200 后再读 404；plugin.json 拒绝单删（400）", async () => {
    const harness = await startWebHarness();
    try {
      await scaffold(harness, "delete-plugin", "needle");
      const removed = await fetch(
        `${harness.baseUrl}/api/plugin-files/delete-plugin/index.ts`,
        { method: "DELETE" },
      );
      expect(removed.status).toBe(200);
      const readAgain = await fetch(
        `${harness.baseUrl}/api/plugin-files/delete-plugin/index.ts`,
      );
      expect(readAgain.status).toBe(404);

      const manifestDelete = await fetch(
        `${harness.baseUrl}/api/plugin-files/delete-plugin/plugin.json`,
        { method: "DELETE" },
      );
      expect(manifestDelete.status).toBe(400);
      expect(
        expectErrorEnvelope({
          status: manifestDelete.status,
          headers: {},
          body: await manifestDelete.text(),
        }).name,
      ).toBe("PluginFileShapeError");
    } finally {
      await harness.cleanup();
    }
  });
});

describe("β3 插件文件面：围栏（Host/Origin）", () => {
  it("数据路由：恶意 Origin 一律 403，无 Origin 的非浏览器客户端放行", async () => {
    const harness = await startWebHarness();
    try {
      await scaffold(harness, "fence-plugin", "needle");

      const evil = await rawRequest(harness.port, {
        method: "GET",
        path: "/api/plugin-files?plugin=fence-plugin",
        headers: { Origin: "http://evil.example:4317" },
      });
      expect(evil.status).toBe(403);

      // 写路由同样被挡，脏腑零接触。
      const evilPut = await rawRequest(harness.port, {
        method: "PUT",
        path: "/api/plugin-files/fence-plugin/note.md",
        headers: {
          Origin: "http://evil.example:4317",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ content: "x" }),
      });
      expect(evilPut.status).toBe(403);

      // 无 Origin（fetch/undici 默认不发）：正常进路由，200。
      const noOrigin = await fetch(
        `${harness.baseUrl}/api/plugin-files?plugin=fence-plugin`,
      );
      expect(noOrigin.status).toBe(200);
    } finally {
      await harness.cleanup();
    }
  });

  it("Host 伪造：任何插件路由都先吃 Host 围栏的 403（DNS rebinding）", async () => {
    const harness = await startWebHarness();
    try {
      const spoofed = await rawRequest(harness.port, {
        method: "POST",
        path: "/api/plugins",
        headers: {
          Host: "evil.example:4317",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "x", template: "needle" }),
      });
      expect(spoofed.status).toBe(403);
      expect(spoofed.body).toMatch(/loopback 白名单/);
    } finally {
      await harness.cleanup();
    }
  });

  it("构件路由的 Origin 三态：恶意 403，null/缺省透传（偏差 3 的沙箱豁免）", async () => {
    const harness = await startWebHarness();
    try {
      await scaffold(harness, "artifact-fence", "needle-client");

      const evil = await rawRequest(harness.port, {
        path: "/api/plugin-artifacts/artifact-fence/client",
        headers: { Origin: "http://evil.example:4317" },
      });
      expect(evil.status).toBe(403);

      // sandbox iframe 导航携带的 Origin: null 必须可达（未构建时以 404 证明穿过了围栏）。
      const nullOrigin = await rawRequest(harness.port, {
        path: "/api/plugin-artifacts/artifact-fence/client",
        headers: { Origin: "null" },
      });
      expect(nullOrigin.status).toBe(404);

      const noOrigin = await rawRequest(harness.port, {
        path: "/api/plugin-artifacts/artifact-fence/client",
      });
      expect(noOrigin.status).toBe(404);

      // 形状非法的构件路径同样 404，不漏给静态面 SPA fallback。
      const weird = await rawRequest(harness.port, {
        path: "/api/plugin-artifacts/artifact-fence/other",
      });
      expect(weird.status).toBe(404);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("β3 插件文件面：整插件删除与挂载态保护", () => {
  it("DELETE 整插件 200 后列树 404；多段路径 400", async () => {
    const harness = await startWebHarness();
    try {
      await scaffold(harness, "remove-me", "needle");
      const removed = await fetch(`${harness.baseUrl}/api/plugins/remove-me`, {
        method: "DELETE",
      });
      expect(removed.status).toBe(200);
      const list = await fetch(`${harness.baseUrl}/api/plugin-files?plugin=remove-me`);
      expect(list.status).toBe(404);

      const multiSegment = await rawRequest(harness.port, {
        method: "DELETE",
        path: "/api/plugins/remove-me/extra/segment",
      });
      expect(multiSegment.status).toBe(400);
    } finally {
      await harness.cleanup();
    }
  });

  it("挂载态删除 409：经 WS 完成信任流装载，unmount 后删除恢复 200", async () => {
    const harness = await startWebHarness();
    const name = "mounted-plugin";
    try {
      await scaffold(harness, name, "needle");
      const collector = await openCollector(
        `ws://127.0.0.1:${harness.port}/api/events`,
      );

      // mount 的 HTTP 应答要等信任询问收口后才返回，故先发起不 await。
      const mountResponse = postCommand(harness.baseUrl, { kind: "pluginsMount", name });
      await collector.waitUntil(
        (frames) =>
          frames.some(
            (frame) =>
              frame.event === "permissionRequested" &&
              (frame.payload as { kind?: string; plugin?: string }).kind === "plugin_trust" &&
              (frame.payload as { plugin?: string }).plugin === name,
          ),
        { label: "mount 触发插件信任询问" },
      );
      const ask = collector.frames.find(
        (frame) => frame.event === "permissionRequested",
      )?.payload as { requestId: string };
      const answer = await postCommand(harness.baseUrl, {
        kind: "respondPermission",
        requestId: ask.requestId,
        response: "allow-always",
      });
      expect(answer.status).toBe(202);
      expect((await mountResponse).status).toBe(202);
      await collector.waitUntil(
        (frames) =>
          frames.some(
            (frame) =>
              frame.event === "pluginLoaded" &&
              (frame.payload as { name?: string }).name === name,
          ),
        { label: "pluginLoaded 到达" },
      );

      // 挂载态：脏腑 isMounted 回调命中，409 状态冲突。
      const blocked = await fetch(`${harness.baseUrl}/api/plugins/${name}`, {
        method: "DELETE",
      });
      expect(blocked.status).toBe(409);
      expect(
        expectErrorEnvelope({
          status: blocked.status,
          headers: {},
          body: await blocked.text(),
        }).name,
      ).toBe("PluginStateError");

      // unmount 后描述符保留、挂载态清除，删除成功。
      const unmount = await postCommand(harness.baseUrl, {
        kind: "pluginsUnmount",
        name,
      });
      expect(unmount.status).toBe(202);
      await collector.waitUntil(
        (frames) =>
          frames.some(
            (frame) =>
              frame.event === "pluginUnloaded" &&
              (frame.payload as { name?: string }).name === name,
          ),
        { label: "pluginUnloaded 到达" },
      );
      const removed = await fetch(`${harness.baseUrl}/api/plugins/${name}`, {
        method: "DELETE",
      });
      expect(removed.status).toBe(200);
      collector.close();
    } finally {
      await harness.cleanup();
    }
  });
});

describe("β3 插件文件面：client 构件流", () => {
  it("构建成功后构件 200：沙箱 CSP/nosniff/no-store 头齐全，卸载插件后 404", async () => {
    const harness = await startWebHarness();
    const name = "studio-client";
    try {
      await scaffold(harness, name, "needle-client");

      // 模板 client 入口依赖 react，临时工作区无 node_modules；
      // 换成零第三方依赖的自包含模块——这正是浏览器工作室里"改码再构建"的真实动作。
      // 字符串里故意放 </script> 探针：验证 HTML 外壳的脚本闭合转义（词法层逃逸面）。
      const replacement = `export function mountClient(): string {
  return "studio-built-client-</script><script>alert(1)</script>";
}
`;
      const put = await fetch(
        `${harness.baseUrl}/api/plugin-files/${name}/client/index.tsx`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: replacement }),
        },
      );
      expect(put.status).toBe(200);

      const collector = await openCollector(
        `ws://127.0.0.1:${harness.port}/api/events`,
      );
      const buildRequestId = "build-route-1";
      const accepted = await postCommand(harness.baseUrl, {
        kind: "pluginsBuild",
        requestId: buildRequestId,
        name,
      });
      expect(accepted.status).toBe(202);
      await collector.waitUntil(
        (frames) =>
          frames.some(
            (frame) =>
              frame.event === "pluginBuildResult" &&
              (frame.payload as { requestId?: string }).requestId === buildRequestId,
          ),
        { label: "pluginBuildResult 按 requestId 回程" },
      );
      const buildResult = collector.frames.find(
        (frame) => frame.event === "pluginBuildResult",
      )?.payload as {
        ok: boolean;
        diagnostics: unknown[];
        targets: Array<"host" | "client">;
        bundleBytes?: { host: number; client?: number };
      };
      expect(buildResult.ok).toBe(true);
      expect(buildResult.diagnostics).toEqual([]);
      expect(buildResult.targets).toEqual(["host", "client"]);
      expect(buildResult.bundleBytes?.client).toBeGreaterThan(0);
      collector.close();

      const artifact = await rawRequest(harness.port, {
        path: `/api/plugin-artifacts/${name}/client`,
      });
      expect(artifact.status).toBe(200);
      // 偏差登记（dogfood）：路由返回 text/html 外壳而非裸 JS——浏览器对
      // text/javascript 导航只渲染源码文本，内联 module 脚本才是唯一可执行形态。
      expect(artifact.headers["content-type"]).toMatch(/text\/html/);
      expect(artifact.headers["x-content-type-options"]).toBe("nosniff");
      expect(artifact.headers["cache-control"]).toBe("no-store");
      expect(artifact.headers["content-security-policy"]).toBe(
        expectedArtifactCsp(harness.port),
      );
      // 外壳形状：doctype + 唯一内联 module 脚本，bundle 原样包在里面。
      expect(artifact.body.startsWith("<!doctype html>")).toBe(true);
      expect(artifact.body).toContain('<script type="module">');
      // 字符串字面量被保留：证明内联的确实是本次构建的 client 产物。
      expect(artifact.body).toContain("studio-built-client");
      // 词法逃逸消毒：bundle 里两处 </script> 都被转义，整份文档只剩外壳自己的
      // 一个闭合标签——任何提前闭合都会让后面的 alert(1) 逃出脚本元素。
      const closers = artifact.body.match(/<\/script/gi) ?? [];
      expect(closers).toHaveLength(1);
      expect(artifact.body).toContain("alert(1)");
      expect(artifact.body).toContain("<\\/script>");

      // 挂载/卸载期的构件可见性：路由只认磁盘文件，不读挂载态。
      // 撤销访问权的真正机制是客户端 clientPlugins 表摘除 → iframe 元素卸载（不再发请求），
      // 而不是 unmount 让路由 404——描述符与文件都要为重新 Mount 保留。
      const lifecycle = await openCollector(
        `ws://127.0.0.1:${harness.port}/api/events`,
      );
      const mountResponse = postCommand(harness.baseUrl, {
        kind: "pluginsMount",
        name,
      });
      await lifecycle.waitUntil(
        (frames) =>
          frames.some(
            (frame) =>
              frame.event === "permissionRequested" &&
              (frame.payload as { kind?: string }).kind === "plugin_trust",
          ),
        { label: "mount 触发联合信任询问" },
      );
      const trustAsk = lifecycle.frames.find(
        (frame) => frame.event === "permissionRequested",
      )?.payload as { requestId: string };
      await postCommand(harness.baseUrl, {
        kind: "respondPermission",
        requestId: trustAsk.requestId,
        response: "allow-always",
      });
      expect((await mountResponse).status).toBe(202);
      await lifecycle.waitUntil(
        (frames) =>
          frames.some(
            (frame) =>
              frame.event === "pluginLoaded" &&
              (frame.payload as { name?: string }).name === name,
          ),
        { label: "pluginLoaded 到达" },
      );
      const whileMounted = await rawRequest(harness.port, {
        path: `/api/plugin-artifacts/${name}/client`,
      });
      expect(whileMounted.status).toBe(200);

      const unmount = await postCommand(harness.baseUrl, {
        kind: "pluginsUnmount",
        name,
      });
      expect(unmount.status).toBe(202);
      await lifecycle.waitUntil(
        (frames) =>
          frames.some(
            (frame) =>
              frame.event === "pluginUnloaded" &&
              (frame.payload as { name?: string }).name === name,
          ),
        { label: "pluginUnloaded 到达" },
      );
      const afterUnmount = await rawRequest(harness.port, {
        path: `/api/plugin-artifacts/${name}/client`,
      });
      expect(afterUnmount.status).toBe(200);
      lifecycle.close();

      // 整插件删除后缓存查询落空：404，iframe 据此不挂载。
      const deleted = await fetch(`${harness.baseUrl}/api/plugins/${name}`, {
        method: "DELETE",
      });
      expect(deleted.status).toBe(200);
      const afterDelete = await rawRequest(harness.port, {
        path: `/api/plugin-artifacts/${name}/client`,
      });
      expect(afterDelete.status).toBe(404);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("β3 插件文件面：装配名录 GET /api/plugins（偏差 5）", () => {
  it("全新工作区返回空数组，脚手架后 200 返回带 kind/enabled 的名录", async () => {
    const harness = await startWebHarness();
    try {
      const empty = await fetch(`${harness.baseUrl}/api/plugins`);
      expect(empty.status).toBe(200);
      expect(await empty.json()).toEqual({ plugins: [] });

      await scaffold(harness, "dir-one", "needle");
      const res = await fetch(`${harness.baseUrl}/api/plugins`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        plugins: Array<{ ref: string; kind: string; name: string; enabled: boolean }>;
      };
      expect(body.plugins).toEqual([
        { ref: "file:dir-one", kind: "file", name: "dir-one", enabled: true },
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it("围栏：恶意 Origin 403，无 Origin 透传；PUT 等其余方法 405", async () => {
    const harness = await startWebHarness();
    try {
      const evil = await rawRequest(harness.port, {
        method: "GET",
        path: "/api/plugins",
        headers: { Origin: "http://evil.example:4317" },
      });
      expect(evil.status).toBe(403);

      const noOrigin = await rawRequest(harness.port, { method: "GET", path: "/api/plugins" });
      expect(noOrigin.status).toBe(200);

      const put = await rawRequest(harness.port, {
        method: "PUT",
        path: "/api/plugins",
        body: "{}",
      });
      expect(put.status).toBe(405);
    } finally {
      await harness.cleanup();
    }
  });

  it("清单语法错误映 500，错误体不含磁盘绝对路径", async () => {
    const harness = await startWebHarness();
    try {
      harness.tmp.write(".warpcode/assembly.jsonc", "{ 坏 JSON");
      const res = await fetch(`${harness.baseUrl}/api/plugins`);
      expect(res.status).toBe(500);
      const body = await res.text();
      expect(body).toContain("装配清单 JSONC 语法错误");
      expect(body).not.toContain(harness.tmp.dir);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("β4.0 创作/编排分离：草稿枚举与 join/leave 指令", () => {
  it("纯 scaffold 不登记：名录为空、drafts 标 listed:false、清单文件不诞生", async () => {
    const harness = await startWebHarness();
    try {
      const create = await fetch(`${harness.baseUrl}/api/plugins`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "draft-one", template: "needle" }),
      });
      expect(create.status).toBe(201);

      const list = await (await fetch(`${harness.baseUrl}/api/plugins`)).json();
      expect(list.plugins).toEqual([]);

      const drafts = await (
        await fetch(`${harness.baseUrl}/api/plugins/drafts`)
      ).json();
      expect(drafts.drafts).toHaveLength(1);
      expect(drafts.drafts[0]).toMatchObject({ name: "draft-one", listed: false });

      const { existsSync } = await import("node:fs");
      // 纯创作不产生 assembly.jsonc（默认人体不被清单诞生挤掉）。
      expect(existsSync(harness.tmp.path(".warpcode", "assembly.jsonc"))).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it("pluginsJoin 登记后名录可见，pluginsLeave 移出但目录保留", async () => {
    const harness = await startWebHarness();
    try {
      await fetch(`${harness.baseUrl}/api/plugins`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "join-me", template: "needle" }),
      });

      const join = await postCommand(harness.baseUrl, { kind: "pluginsJoin", name: "join-me" });
      expect(join.status).toBe(202);
      const afterJoin = await (await fetch(`${harness.baseUrl}/api/plugins`)).json();
      expect(afterJoin.plugins.map((p: { name: string }) => p.name)).toContain("join-me");

      const leave = await postCommand(harness.baseUrl, { kind: "pluginsLeave", name: "join-me" });
      expect(leave.status).toBe(202);
      const afterLeave = await (await fetch(`${harness.baseUrl}/api/plugins`)).json();
      expect(afterLeave.plugins).toEqual([]);
      const { existsSync } = await import("node:fs");
      expect(
        existsSync(harness.tmp.path(".warpcode", "plugins", "join-me", "plugin.json")),
      ).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });
});
