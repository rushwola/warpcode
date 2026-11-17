/**
 * WebSocket hub（β2 事件下行通道）。
 *
 * 一个 hub 对接一条 HTTP server 的 upgrade 面，职责四件：
 * 1. 升级围栏：只接 /api/events，Origin 过 loopback 白名单，非浏览器无 Origin 放行；
 * 2. 连接集 fan-out：投影总线一次发射，所有存活连接各收一份（为 v2.1 多客户端留地）；
 * 3. ?since 回放：连接建立时从观控脏腑环形缓冲切片补历史，起点已淘汰发 _gap；
 * 4. 慢消费者保护：单连接发送缓冲超 1MB 直接关连接，反压绝不反噬 turn。
 *
 * seq 纪律（spec §6.3）：序号由观控脏腑环形缓冲单点分配，hub 透传不重新编号。
 * 实时帧的取法：hub 自己也订阅投影总线，每次总线发射后向 runtime 要"高水位之后的
 * 环切片"——debug 脏腑在 runtime 启动时即预热，其环写入订阅早于 hub 注册，Set 按
 * 插入序投递保证事件进环在先。观测插件 reload 后新环 seq 从 1 重来，drain 检出
 * 非连续切片即广播 _gap 并从 0 重拉，客户端丢弃增量幻想改走快照重建。
 */
import type { Server as HttpServer, IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import {
  PROJECTION_EVENT_NAMES,
  type RingReplay,
  type V2Runtime,
} from "../../../v2/runtime/index.js";
import { isAllowedOrigin } from "./http-routes.js";

/** 慢消费者阈值：单个 socket 待发缓冲超过 1MB 即关连接（spec §6.3）。 */
const SLOW_CONSUMER_BYTES = 1024 * 1024;

/**
 * 线上导线帧：业务帧带环 seq；控制帧 seq 恒为 0，走独立通道不更新客户端 lastSeq。
 * 第三种 seq:0 形态是无观测人体时的"当下帧"（spec §8.6）：环不存在就没有序号可带，
 * 业务事件仍原样透传，只是不可回放、客户端不得用它推进 lastSeq。
 */
type WireFrame =
  | { seq: number; event: string; payload: unknown }
  | { seq: 0; event: "_gap"; payload: { missed: true } }
  | {
      seq: 0;
      event: "_hello";
      payload: { serverTs: number; ringSize: number | null; workspace: string };
    };

export interface WsHubDeps {
  /** 共享同一条 HTTP server：noServer 模式手动接管 upgrade。 */
  server: HttpServer;
  /** 环切片与载波订阅都经 runtime 门面，hub 不直连内核/脏腑。 */
  runtime: V2Runtime;
  /** 白名单按实际监听端口构造（--port 0 时是系统分配端口）。 */
  port: number;
  /** _hello 携带的工作区绝对路径。 */
  workspace: string;
  /** 时钟注入（测试用），缺省 Date.now。 */
  now?: () => number;
  /**
   * 测试缝：每条连接建立时回调服务端 ws 实例。生产不传；慢消费者测试借此
   * 覆写 bufferedAmount——真 TCP 背压取决于各系统 loopback 缓冲量级，不可断言。
   */
  onConnection?: (socket: WebSocket) => void;
}

export interface WsHub {
  /** 当前存活连接数（多连接 fan-out 测试与健康检查用）。 */
  connectionCount(): number;
  /** 关闭全部 WS 连接；HTTP server 本身的关闭由 createWebServer 负责。 */
  close(): Promise<void>;
}

export function createWsHub(deps: WsHubDeps): WsHub {
  const now = deps.now ?? Date.now;
  const wss = new WebSocketServer({ noServer: true });
  /** 全局高水位：hub 已广播的最大环 seq，所有连接共享同一条实时流。 */
  let highWater = 0;

  function send(socket: WebSocket, frame: WireFrame): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    // 慢消费者：缓冲堆积说明客户端不读了，关掉让它走标准重连协议，
    // 绝不能 await 背压——总线发射是同步的，等待会卡住 turn。
    if (socket.bufferedAmount > SLOW_CONSUMER_BYTES) {
      socket.close(1013, "slow consumer");
      return;
    }
    socket.send(JSON.stringify(frame));
  }

  function broadcast(frame: WireFrame): void {
    for (const socket of wss.clients) send(socket, frame);
  }

  /**
   * 把环切片推给单个连接（连接初装或 gap 重建）。gap 时只发控制帧，
   * 由客户端决定发 debugQuery 快照三连，hub 不替客户端编排状态机。
   */
  function pushReplay(socket: WebSocket, afterSeq: number): void {
    const replay: RingReplay = deps.runtime.replayRing(afterSeq);
    if (!replay.available) return; // 无观测人体：没有环可回放，实时帧仍照常 fan-out。
    if (replay.gap) {
      send(socket, { seq: 0, event: "_gap", payload: { missed: true } });
      return;
    }
    for (const frame of replay.events) {
      send(socket, { seq: frame.seq, event: frame.event, payload: frame.payload });
    }
  }

  /**
   * 实时 drain：总线每发一帧就拉一次高水位之后的环切片。
   * 观测人体缺席时环不可用，降级为 seq:0 原样透传——业务帧不依赖观测插件
   *（spec §8.6：卸掉观测件后对话视图照常工作），客户端把 seq:0 业务帧视为
   * "只活在当下、不可回放"，不推进 lastSeq。入参只在这条降级分支使用。
   */
  function drain(liveEvent?: string, livePayload?: unknown): void {
    const replay = deps.runtime.replayRing(highWater);
    if (!replay.available) {
      if (liveEvent) broadcast({ seq: 0, event: liveEvent, payload: livePayload });
      return;
    }
    if (replay.gap) {
      // 高水位已滚出环：广播 gap 后从现存最老帧之前重拉，避免丢掉整窗。
      broadcast({ seq: 0, event: "_gap", payload: { missed: true } });
      highWater = (replay.oldestSeq ?? 1) - 1;
      drain();
      return;
    }
    if (replay.events.length === 0) return;
    // reload 自愈：新环 seq 从 1 重来，切片必然不连续。广播 gap、水位归零重拉。
    if (replay.events[0].seq !== highWater + 1) {
      broadcast({ seq: 0, event: "_gap", payload: { missed: true } });
      highWater = 0;
      drain();
      return;
    }
    for (const frame of replay.events) {
      broadcast({ seq: frame.seq, event: frame.event, payload: frame.payload });
      highWater = frame.seq;
    }
  }

  // 全量投影事件逐个订阅（名单常量唯一事实源，新增事件自动 fan-out）：
  // 任何一个发射都可能意味着环里有新帧，统一 drain。
  // 重复 drain 是空切片早退，不会重复广播（环切片按 seq 严格大于水位过滤）。
  // name/payload 只在"无环降级"分支使用：有环时真相以环切片为准，不直接信任入参。
  const disposers = PROJECTION_EVENT_NAMES.map((name) =>
    deps.runtime.carrier.on(name, (payload) => drain(name, payload)),
  );

  deps.server.on("upgrade", (req, socketDuplex, head) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${deps.port}`);
    if (url.pathname !== "/api/events") {
      // 不是事件通道的升级请求：直接销毁，不回 HTTP 响应，不给扫描器多余信息。
      socketDuplex.destroy();
      return;
    }
    if (!isAllowedOrigin(req.headers.origin, deps.port)) {
      // 跨站 WS 是 DNS rebinding 的主要打击面，非法 Origin 硬性拒绝。
      socketDuplex.destroy();
      return;
    }

    wss.handleUpgrade(req, socketDuplex, head, (ws) => {
      wss.emit("connection", ws, req);
      handleConnection(ws, req, url);
    });
  });

  function handleConnection(ws: WebSocket, _req: IncomingMessage, url: URL): void {
    deps.onConnection?.(ws);
    const replay = deps.runtime.replayRing(0);
    // 首帧 _hello：控制帧 seq:0，ringSize 在无观测人体时给 null（客户端据此显空态）。
    send(ws, {
      seq: 0,
      event: "_hello",
      payload: {
        serverTs: now(),
        ringSize: replay.available ? replay.ringSize : null,
        workspace: deps.workspace,
      },
    });

    // ?since 缺省/0 = 首连，先补环内全部留存再进实时组；显式 since 走增量回放。
    const sinceRaw = url.searchParams.get("since");
    const since = sinceRaw === null ? 0 : Number(sinceRaw);
    if (Number.isFinite(since) && since > 0) pushReplay(ws, since);
    else if (replay.available) {
      for (const frame of replay.events) {
        send(ws, { seq: frame.seq, event: frame.event, payload: frame.payload });
      }
    }

    // 客户端→服务端的文本帧在 β2 没有协议地位（指令只走 HTTP POST）：
    // 收到即关，防止把 WS 养成第二条指令通道。
    ws.on("message", () => {
      ws.close(1008, "events channel is downlink-only");
    });
  }

  return {
    connectionCount: () => wss.clients.size,
    async close() {
      for (const dispose of disposers) dispose();
      for (const socket of wss.clients) {
        socket.close(1001, "server shutting down");
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
