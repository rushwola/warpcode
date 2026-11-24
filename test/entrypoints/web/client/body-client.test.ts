/**
 * BodyClient 传输类单测（node 环境，假 fetch 注入）。
 * 覆盖：八条 /api/bodies 路由的 URL/方法组装、错误信封 name 重建、二进制导入导出。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { BodyClient } from "../../../../src/entrypoints/web/client/lib/body-client.js";

const BASE = "http://127.0.0.1:4317";

interface FetchCall {
  input: unknown;
  init?: RequestInit;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return body;
    },
    async blob() {
      return new Blob([new Uint8Array([1, 2, 3])]);
    },
  } as unknown as Response;
}

function fakeFetch(responses: Response | Response[]) {
  const calls: FetchCall[] = [];
  const queue = Array.isArray(responses) ? responses : [responses];
  const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
    calls.push({ input, init });
    return queue.shift() ?? jsonResponse(200, {});
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

afterEach(() => vi.restoreAllMocks());

describe("v2 web client BodyClient", () => {
  it("listBodies/currentBinding 走 GET 并解包", async () => {
    const { fetchImpl, calls } = fakeFetch([
      jsonResponse(200, { bodies: [{ ref: "a@1" }] }),
      jsonResponse(200, { body: "a@1" }),
    ]);
    const client = new BodyClient(BASE, fetchImpl);

    expect((await client.listBodies()).bodies).toEqual([{ ref: "a@1" }]);
    expect(await client.currentBinding()).toEqual({ body: "a@1" });
    expect((calls[0].input as string).endsWith("/api/bodies")).toBe(true);
    expect((calls[1].input as string).endsWith("/api/bodies/current")).toBe(true);
    expect(calls.every((c) => c.init?.method === undefined)).toBe(true);
  });

  it("createFromTemplate/bind 走 POST JSON，载荷含全部字段", async () => {
    const { fetchImpl, calls } = fakeFetch([
      jsonResponse(201, { ref: "new@1.0.0" }),
      jsonResponse(200, { ok: true, ref: "new@1.0.0" }),
    ]);
    const client = new BodyClient(BASE, fetchImpl);

    await client.createFromTemplate("empty-body", "new", "1.0.0");
    await client.bind("new@1.0.0");

    expect(calls[0].init?.method).toBe("POST");
    expect(JSON.parse(calls[0].init?.body as string)).toEqual({
      templateId: "empty-body",
      name: "new",
      version: "1.0.0",
    });
    expect(JSON.parse(calls[1].init?.body as string)).toEqual({ ref: "new@1.0.0" });
  });

  it("ref 中的 @ 被编码进路径，readiness 正确取到", async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(200, { missingProviders: [], hasRequirements: false }));
    const client = new BodyClient(BASE, fetchImpl);

    await client.readiness("a b@1.0.0");
    expect(calls[0].input).toContain(encodeURIComponent("a b@1.0.0"));
  });

  it("importArchive 以 application/zip 发送原始字节", async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(201, { ref: "in@1" }));
    const client = new BodyClient(BASE, fetchImpl);

    await client.importArchive(new Uint8Array([80, 75, 3, 4]));
    expect(calls[0].init?.method).toBe("POST");
    expect(calls[0].init?.headers).toMatchObject({ "Content-Type": "application/zip" });
    expect(calls[0].init?.body).toBeInstanceOf(Blob);
  });

  it("exportArchive 返回 Blob，走 GET", async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse(200, {}));
    const client = new BodyClient(BASE, fetchImpl);

    const blob = await client.exportArchive("a@1");
    expect(blob).toBeInstanceOf(Blob);
    expect(calls[0].init?.method).toBeUndefined();
  });

  it("错误响应重建带 name 的 Error，调用方可按名字判分支", async () => {
    const response = {
      status: 409,
      ok: false,
      async json() {
        return { error: { name: "BodyStoreError", message: "人体已存在" } };
      },
    } as unknown as Response;
    const client = new BodyClient(BASE, fakeFetch(response).fetchImpl);

    await expect(client.bind("dup@1")).rejects.toMatchObject({
      name: "BodyStoreError",
      message: "人体已存在",
    });
  });

  it("非 JSON 错误体退化为状态码文案，不抛解析异常", async () => {
    const response = {
      status: 502,
      ok: false,
      async json() {
        throw new Error("not json");
      },
    } as unknown as Response;
    const client = new BodyClient(BASE, fakeFetch(response).fetchImpl);

    await expect(client.listBodies()).rejects.toThrow("HTTP 502");
  });
});
