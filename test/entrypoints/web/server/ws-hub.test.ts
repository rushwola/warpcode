/**
 * WebSocket hub 协议测试（β2 M2a）。
 *
 * 经真 createV2Runtime（七件套 + 假 llm）+ 真 createWebServer（端口 0）驱动，
 * 客户端用 Node 全局 WebSocket，贴浏览器形态；唯独慢消费者用例需要底层 socket
 * pause 能力，全局 WebSocket 不暴露 net.Socket，改用 ws 包客户端（依赖已在树）。
 *
 * 覆盖 spec §6.3–6.5：_hello、?since 回放、_gap、fan-out、下行-only 1008、
 * Origin/路径围栏、慢消费者 1013、无观测人体的 seq:0 透传。
 */
import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Kernel } from "../../../../src/v2/kernel/index.js";
import type { LoggerZang } from "../../../../src/v2/plugins/observability/types.js";
import { createWsHub } from "../../../../src/entrypoints/web/server/ws-hub.js";
import {
  openCollector,
  postCommand,
  startWebHarness,
  type WebHarness,
  type WireFrame,
} from "../support/web-harness.js";
import { waitFor } from "../../../v2/support/runtime-harness.js";

/** 六插件无观测件清单（与 assembly-integration 测试同构：清单完全覆盖语义）。 */
const NO_OBSERVABILITY_MANIFEST = {
  plugins: [
    { ref: "builtin:core-zang" },
    { ref: "builtin:base" },
    { ref: "builtin:tool-meridian" },
    { ref: "builtin:tool-read-file" },
    { ref: "builtin:tool-bash" },
    { ref: "builtin:turn-runner" },
  ],
};

/** 经生产同序快照拿一个脏腑实例（仅调同步方法用）。 */
async function resolveZang<T>(kernel: Kernel, key: string): Promise<T> {
  await kernel.preheat(key);
  const snap = kernel.snapshot();
  try {
    return (snap.zang as Record<string, unknown>)[key] as T;
  } finally {
    snap.release();
  }
}

/** 经 HTTP 跑一个完整 turn 并等待 WS 侧见到 turnComplete。 */
async function runTurnAndWait(
  harness: WebHarness,
  frames: WireFrame[],
  text = "你好",
): Promise<void> {
  const response = await postCommand(harness.baseUrl, { kind: "sendUserMessage", text });
  expect(response.status).toBe(202);
  await waitFor(
    () => frames.some((f) => f.event === "turnComplete"),
    { label: "WS 收到 turnComplete" },
  );
}

/** 等一个打开失败的 WebSocket 落地（error/close 二选一）。 */
function expectUpgradeRejected(url: string, headers?: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    // Node 全局 WebSocket（undici）构造参数支持 WebSocketInit.headers，但工程 lib 里
    // DOM 的 WebSocket 类型优先、只认 protocols 字符串；局部 unknown 二重 cast 隔离差异。
    const init = (headers ? { headers } : undefined) as unknown as string | string[] | undefined;
    const ws = new WebSocket(url, init);
    const timer = setTimeout(() => reject(new Error("升级失败未在时限内落地")), 5000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      reject(new Error("非法升级竟成功了"));
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      expect(ws.readyState).not.toBe(WebSocket.OPEN);
      resolve();
    });
  });
}

describe("v2 web ws-hub 连接与 _hello", () => {
  it("首帧恒为 _hello 控制帧：seq:0、ringSize 数字、workspace 为启动目录", async () => {
    const harness = await startWebHarness();
    try {
      const collector = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      expect(collector.frames[0]).toMatchObject({
        seq: 0,
        event: "_hello",
      });
      const hello = collector.frames[0].payload as {
        serverTs: number;
        ringSize: number | null;
        workspace: string;
      };
      expect(hello.ringSize).toBe(512);
      expect(hello.workspace).toBe(harness.tmp.dir);
      expect(typeof hello.serverTs).toBe("number");
      expect(harness.server.connectionCount()).toBe(1);
      collector.close();
    } finally {
      await harness.cleanup();
    }
  });

  it("连接关闭后 connectionCount 归零", async () => {
    const harness = await startWebHarness();
    try {
      const a = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      const b = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      expect(harness.server.connectionCount()).toBe(2);
      a.close();
      b.close();
      await waitFor(() => harness.server.connectionCount() === 0, { label: "连接全部退出" });
    } finally {
      await harness.cleanup();
    }
  });
});

describe("v2 web ws-hub 环形回放与实时流", () => {
  it("首连补环内全量留存：业务帧 seq 从 1 单调，_hello 不占序号", async () => {
    const harness = await startWebHarness();
    try {
      const warm = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      await runTurnAndWait(harness, warm.frames);
      warm.close();

      // 新连接：首帧 _hello 之后应拿到环内全部历史帧。
      const late = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      await late.waitUntil((f) => f.some((frame) => frame.event === "turnComplete"));
      const business = late.frames.filter((f) => f.event !== "_hello");
      expect(business.length).toBeGreaterThan(0);
      const seqs = business.map((f) => f.seq);
      expect(seqs[0]).toBe(1);
      seqs.forEach((seq, i) => {
        if (i > 0) expect(seq).toBe(seqs[i - 1] + 1);
      });
      late.close();
    } finally {
      await harness.cleanup();
    }
  });

  it("?since=N 增量回放：只补严格大于 N 的帧，后续实时帧序号严格接续", async () => {
    const harness = await startWebHarness();
    try {
      const first = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      await runTurnAndWait(harness, first.frames, "第一轮");
      const maxSeq = Math.max(...first.frames.map((f) => f.seq));
      first.close();

      const second = await openCollector(
        `ws://127.0.0.1:${harness.port}/api/events?since=${maxSeq}`,
      );
      // 回放切片里不允许出现 <= maxSeq 的旧帧。
      await runTurnAndWait(harness, second.frames, "第二轮");
      const business = second.frames.filter((f) => f.event !== "_hello");
      expect(business.length).toBeGreaterThan(0);
      expect(business.every((f) => f.seq > maxSeq)).toBe(true);
      // 实时接续：首帧序号恰为 maxSeq+1（回放与实时共享同一条环序列）。
      expect(business[0].seq).toBe(maxSeq + 1);
      second.close();
    } finally {
      await harness.cleanup();
    }
  });

  it("起点已滚出环：_gap 控制帧要求快照重建，且不推进序号语义", async () => {
    const harness = await startWebHarness({
      observabilityConfig: { ringSize: 4 },
    });
    try {
      // 先把环填满并淘汰旧帧：容量 4 的小环 + 一个真实 turn（产生十余帧）。
      const warm = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      await runTurnAndWait(harness, warm.frames);
      warm.close();

      // since=1 而最老存活 seq 已大于 1：客户端要的起点被淘汰，必须 _gap。
      // 注意 since 远超 newest（如 999999）语义是"客户端领先"，回空切片而非 gap。
      const stale = await openCollector(
        `ws://127.0.0.1:${harness.port}/api/events?since=1`,
      );
      await stale.waitUntil((f) => f.some((frame) => frame.event === "_gap"), {
        label: "收到 _gap",
      });
      const gap = stale.frames.find((f) => f.event === "_gap");
      expect(gap).toMatchObject({ seq: 0, payload: { missed: true } });
      stale.close();
    } finally {
      await harness.cleanup();
    }
  });

  it("多连接 fan-out：一次 turn 的实时帧原样到达每个存活连接", async () => {
    const harness = await startWebHarness();
    try {
      const a = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      const b = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      await runTurnAndWait(harness, a.frames);

      await b.waitUntil((f) => f.some((frame) => frame.event === "turnComplete"), {
        label: "连接 B 收到 turnComplete",
      });
      // 剥掉各自首帧 _hello 后，两条流的业务帧序列逐帧相等。
      const stripHello = (frames: WireFrame[]): WireFrame[] =>
        frames.filter((f) => f.event !== "_hello");
      expect(stripHello(b.frames)).toEqual(stripHello(a.frames));
      a.close();
      b.close();
    } finally {
      await harness.cleanup();
    }
  });
});

describe("v2 web ws-hub 协议纪律与围栏", () => {
  it("下行-only：客户端发任何文本帧即被 1008 关闭", async () => {
    const harness = await startWebHarness();
    try {
      const closed = new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${harness.port}/api/events`);
        const timer = setTimeout(() => reject(new Error("1008 关闭超时")), 5000);
        ws.addEventListener("open", () => ws.send("偷运一条指令"));
        ws.addEventListener("close", (event) => {
          clearTimeout(timer);
          expect(event.code).toBe(1008);
          resolve();
        });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("意外 error"));
        });
      });
      await closed;
    } finally {
      await harness.cleanup();
    }
  });

  it("非法 Origin 的升级直接销毁，连接打不开", async () => {
    const harness = await startWebHarness();
    try {
      await expectUpgradeRejected(
        `ws://127.0.0.1:${harness.port}/api/events`,
        { Origin: `http://evil.example:${harness.port}` },
      );
      // 被拒连接不计入连接集。
      expect(harness.server.connectionCount()).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it("非 /api/events 路径的升级直接销毁", async () => {
    const harness = await startWebHarness();
    try {
      await expectUpgradeRejected(`ws://127.0.0.1:${harness.port}/ws/other`);
      expect(harness.server.connectionCount()).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it("慢消费者：单连接缓冲超 1MB 被 1013 关闭，不影响其他连接与 turn", async () => {
    const harness = await startWebHarness();
    // 独立裸 server + 第二个 hub（复用同一 runtime 的总线与环），只为拿到 onConnection
    // 测试缝注入服务端 ws 实例。真 TCP 背压取决于各系统 loopback 缓冲量级（macOS 内核
    // 可吸收数十 MB），不可断言；直接覆写 bufferedAmount 精确驱动阈值分支。
    const rawServer = createServer();
    let armed = false;
    let slowSocket: { readyState: number } | undefined;
    const hub = createWsHub({
      server: rawServer,
      runtime: harness.runtime,
      port: 0,
      workspace: harness.tmp.dir,
      onConnection(socket) {
        // 只对第一条连接（慢消费者）动手脚，第二条保持健康，验证反压不牵连无辜。
        if (slowSocket) return;
        slowSocket = socket;
        Object.defineProperty(socket, "bufferedAmount", {
          configurable: true,
          // _hello 发送时未 arm（返 0）正常通过；arm 后恒在 1MB 阈值之上。
          get: () => (armed ? 2 * 1024 * 1024 : 0),
        });
      },
    });
    await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
    const rawPort = (rawServer.address() as AddressInfo).port;
    try {
      const slow = await openCollector(`ws://127.0.0.1:${rawPort}/api/events`);
      expect(slow.frames[0].event).toBe("_hello");

      // 健康连接并排存活：onConnection 不再覆写它的 bufferedAmount。
      const healthy = await openCollector(`ws://127.0.0.1:${rawPort}/api/events`);

      const slowClosed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("慢消费者 1013 超时")), 5000);
        // 全局 WebSocket 拿不到 close 事件回调外的句柄，用一次性帧轮询兜底关连判定：
        // 直接在底层 ws 上监听——经 onConnection 抓到的服务端实例关闭即反压生效。
        const serverSide = slowSocket as unknown as {
          on(event: string, cb: (code: number) => void): void;
        };
        serverSide.on("close", (code: number) => {
          clearTimeout(timer);
          expect(code).toBe(1013);
          resolve();
        });
      });

      // arm 后制造一帧总线事件：hub drain → 广播 → 慢连接 send 前检查超阈 → 1013。
      armed = true;
      const logger = await resolveZang<LoggerZang>(harness.runtime.kernel, "logger");
      logger.info("触发慢消费者判定");
      await slowClosed;
      slow.close();

      // 肇事连接退场后，健康连接仍在实时收帧，总线没有被反压卡住。
      await postCommand(harness.baseUrl, { kind: "sendUserMessage", text: "善后 turn" });
      await healthy.waitUntil((f) => f.some((frame) => frame.event === "turnComplete"), {
        label: "健康连接在慢连接被杀后仍收全 turn",
      });
      healthy.close();
      // close 握手是异步的：服务端连接集在关闭帧完成后才收缩。
      await waitFor(() => hub.connectionCount() === 0, { label: "hub 连接集清空" });
    } finally {
      await hub.close();
      await new Promise<void>((done) => {
        rawServer.closeAllConnections?.();
        rawServer.close(() => done());
      });
      await harness.cleanup();
    }
  });
});

describe("v2 web ws-hub 无观测人体降级", () => {
  it("卸掉 observability：_hello.ringSize=null，业务帧以 seq:0 照常透传", async () => {
    const harness = await startWebHarness({ manifest: NO_OBSERVABILITY_MANIFEST });
    try {
      const collector = await openCollector(`ws://127.0.0.1:${harness.port}/api/events`);
      expect((collector.frames[0].payload as { ringSize: number | null }).ringSize).toBeNull();

      await runTurnAndWait(harness, collector.frames);
      const business = collector.frames.filter((f) => f.event !== "_hello");
      expect(business.some((f) => f.event === "turnStarted")).toBe(true);
      expect(business.some((f) => f.event === "turnComplete")).toBe(true);
      // 无环即无序号：所有业务帧 seq 恒 0，客户端不得据此推进 lastSeq。
      expect(business.every((f) => f.seq === 0)).toBe(true);
      collector.close();
    } finally {
      await harness.cleanup();
    }
  });
});
