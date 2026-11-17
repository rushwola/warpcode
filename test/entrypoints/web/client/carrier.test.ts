/**
 * HttpWsCarrier 传输类单测（node 环境，不开真 socket）。
 *
 * 重点钉死一个浏览器专属事故：全局 fetch 被存成实例属性后以方法形式调用，
 * 接收器从 Window 变成 carrier 实例，Chrome 抛 Illegal invocation；Node 的
 * undici fetch 不做 Web IDL 品牌检查，conformance 真机测试覆盖不到，只能在此
 * 用"带品牌检查的假 fetch"复刻浏览器语义。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpWsCarrier } from "../../../../src/entrypoints/web/client/lib/carrier-http-ws.js";
import type { RuntimeCommand } from "../../../../src/v2/contract/commands.js";

const command: RuntimeCommand = {
  kind: "debugQuery",
  requestId: "t-1",
  query: "turnState",
};

describe("v2 web client carrier：fetch 接收器绑定", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("默认 fetch 经 globalThis 成员调用，通过浏览器 Window 品牌检查（不抛 Illegal invocation）", async () => {
    // 复刻 Chrome：原生 fetch 只接受 Window 作为 this，脱离窗口的裸引用调用即抛错。
    const brandCheckedFetch = vi.fn(function (this: unknown, input: unknown, init?: unknown) {
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      return Promise.resolve({ status: 202, input, init } as unknown as Response);
    });
    vi.stubGlobal("fetch", brandCheckedFetch);

    // manualConnect：构造不触发 WebSocket，本用例只验 fetch 路径。
    const carrier = new HttpWsCarrier("http://127.0.0.1:4317", { manualConnect: true });
    await expect(carrier.send(command)).resolves.toBeUndefined();

    // URL 与请求体按导线契约组装，品牌检查也确实被执行过（证明假 fetch 生效）。
    expect(brandCheckedFetch).toHaveBeenCalledTimes(1);
    const [input, init] = brandCheckedFetch.mock.calls[0];
    expect(input).toBe("http://127.0.0.1:4317/api/commands");
    expect(init).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
  });

  it("注入的 fetchImpl 优先生效，错误响应按信封重建 Error 并保留 name", async () => {
    const injected = vi.fn(async () => ({
      status: 409,
      async json() {
        return { error: { name: "RuntimeBusyError", message: "turn 在飞" } };
      },
    }));
    const carrier = new HttpWsCarrier("http://127.0.0.1:4317", {
      manualConnect: true,
      fetchImpl: injected as unknown as typeof fetch,
    });
    await expect(carrier.send(command)).rejects.toMatchObject({
      name: "RuntimeBusyError",
      message: "turn 在飞",
    });
  });
});
