/**
 * HttpWsCarrier：浏览器半的 Carrier 实现（β2 第二载体的客户端传输）。
 *
 * 与 InProcessCarrier 实现同一份 Carrier 契约，但机制完全不同：
 * - send：fetch POST /api/commands，202 即投递成功；4xx/5xx 按 {error:{name,message}}
 *   重建 Error 并保留 .name（RuntimeBusyError 的调用方仍按 .name 判互斥），rejection
 *   语义与 in-process 载体对齐——场景代码不需要知道自己跑在哪种载体上；
 * - on：一条下行-only WebSocket /api/events，按帧的 event 名分发给本地处理器。
 *
 * 纪律：
 * 1. 本文件零 DOM、零 React，只用全局 fetch/WebSocket——浏览器与 Node 22+（undici）
 *    都提供这两个全局，vitest 因此能直接跑同一份客户端传输代码做双载体符合性测试；
 * 2. 对 v2 只允许顶层 import type 引用 contract（边界规则五 b）：导线帧形状在本文件
 *    内做结构窄化，不 import 任何 v2 运行时代理；
 * 3. 传输类只提供机制（connect/reconnect/close/lastSeq），不内置重连退避状态机——
 *    那是 M3 store 层的策略；seq:0 控制帧（_hello/_gap）走 onControl 回调，不进业务
 *    处理器，也不推进 lastSeq（断线重连协议 spec §6.4）。
 */
import type { Carrier } from "../../../../v2/contract/carrier.js";
import type { RuntimeCommand } from "../../../../v2/contract/commands.js";
import type { ProjectionEvents } from "../../../../v2/contract/events.js";

/** 本地 Disposer 形态：不引 kernel 类型（规则五 b 只开 contract 一条窄缝），结构同构即可。 */
type Disposer = () => void;

/** 服务端导线帧（与 ws-hub.ts 的 WireFrame 同构，跨边界只能复制形状不能值导入）。 */
interface WireFrame {
  seq: number;
  event: string;
  payload: unknown;
}

/** 控制帧回调的入参：seq 恒 0，单独一条通道，不参与业务事件分发。 */
export interface ControlFrame {
  event: "_hello" | "_gap";
  payload: unknown;
}

/** 连接状态：M3 侧栏连接灯与"重连期禁输入"直接消费这三态。 */
export type CarrierConnectionStatus = "connecting" | "open" | "closed";

export interface HttpWsCarrierOptions {
  /** 首连 ?since 起点，缺省 0（服务端补环内全量留存）。 */
  initialSince?: number;
  /** 控制帧回调（_hello 工作区/环容量、_gap 快照重建请求）。 */
  onControl?: (frame: ControlFrame) => void;
  /** 连接状态变化回调；构造后首次回调必为 "connecting"。 */
  onStatus?: (status: CarrierConnectionStatus) => void;
  /**
   * WS 工厂接缝：生产用全局 WebSocket；测试可注入假实现或加自定义请求头
   *（undici 的 WebSocketInit.headers 在 DOM lib 类型里不可见，注入比 cast 干净）。
   */
  webSocketFactory?: (url: string) => WebSocket;
  /** fetch 接缝：生产用全局 fetch；测试可注入桩。 */
  fetchImpl?: typeof fetch;
  /**
   * 手动连接模式：构造后不立即开 WS，由调用方显式 open()。
   * 支撑挂载次序纪律——store 先 open()/whenHello() 拿到协议起跑线，再发 debugQuery
   * 快照三连：debugResult 只走 WS 下行，若先查后连，等待者永远等不到回程（spec §8.2）。
   */
  manualConnect?: boolean;
}

/** 把 http(s) base URL 换成 ws(s) 事件通道 URL，并挂 ?since。 */
function buildWsUrl(baseUrl: string, since: number): string {
  const wsRoot = baseUrl.replace(/^http/, "ws").replace(/\/+$/, "");
  return `${wsRoot}/api/events${since > 0 ? `?since=${since}` : ""}`;
}

/**
 * 按错误响应体重建 Error：保留服务端归一化后的 name/message，
 * 让 `error.name === "RuntimeBusyError"` 与 toThrow(message) 两种断言跨载体同形。
 * 拿不到 JSON 信封时退化为状态码文案，绝不把响应体原样泄漏进消息。
 */
async function toTransportError(response: Response): Promise<Error> {
  let name = "Error";
  let message = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as { error?: { name?: string; message?: string } };
    if (body.error && typeof body.error.message === "string") {
      name = typeof body.error.name === "string" ? body.error.name : "Error";
      message = body.error.message;
    }
  } catch {
    // 非 JSON 错误页（理论上不该出现，路由层统一信封）：保留状态码文案即可。
  }
  const error = new Error(message);
  error.name = name;
  return error;
}

export class HttpWsCarrier implements Carrier {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocket;
  private readonly onControl?: (frame: ControlFrame) => void;
  private readonly onStatus?: (status: CarrierConnectionStatus) => void;

  /** 事件名 → 处理器集合；载体不做事件变形，payload 原样投递。 */
  private readonly handlers = new Map<string, Set<(payload: unknown) => void>>();
  /**
   * 业务帧级处理器（含导线 seq）：Carrier 契约的 on() 只投递 payload，
   * 但客户端 store 的事件 tail 与重连去重闸门必须看见 seq。控制帧不进这里——
   * 它们走 onControl 专用通道，语义上不属于业务流。
   */
  private readonly frameHandlers = new Set<
    (frame: { seq: number; event: string; payload: unknown }) => void
  >();
  /** 控制帧处理器（_hello/_gap）：与构造选项 onControl 并存，store 组合接线用这个。 */
  private readonly controlHandlers = new Set<(frame: ControlFrame) => void>();
  /** 连接状态处理器：与构造选项 onStatus 并存，侧栏连接灯订阅这个。 */
  private readonly statusHandlers = new Set<
    (status: CarrierConnectionStatus) => void
  >();
  private socket: WebSocket | undefined;
  /** 每代 socket 的监听器摘除函数（addEventListener 不受 onmessage=null 影响）。 */
  private readonly socketTeardowns = new WeakMap<WebSocket, () => void>();
  /** 当前连接的就绪 Promise：open 兑现、open 前失败拒绝。 */
  private ready: Promise<void> | undefined;
  /** 主动 close 标志：永久关闭后迟到的 close 事件不再发状态回调。 */
  private closed = false;
  /** 已收到的最大业务帧 seq；seq:0 帧不推进（无环降级/控制帧语义）。 */
  private lastSeq = 0;
  /** manualConnect 模式下首次 open 的 ?since 起点。 */
  private pendingSince = 0;
  /** _hello 到达承诺：连接就绪的协议级信号（open 之后首帧必为 _hello）。 */
  private helloResolve: ((frame: ControlFrame) => void) | undefined;
  private helloPromise: Promise<ControlFrame> | undefined;

  constructor(baseUrl: string, options: HttpWsCarrierOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    // 必须用箭头函数包住全局 fetch，不能直接存裸引用：浏览器原生 fetch 是 Web IDL
    // 平台方法，强制接收器为 Window——之后以 this.fetchImpl(...) 方法形式调用时
    // this 是 carrier 实例，Chrome 抛 "Failed to execute 'fetch' on 'Window':
    // Illegal invocation"。包体内还必须显式写 globalThis.fetch(...)：ESM 严格模式下
    // 裸标识符调用的 this 是 undefined，照样过不了品牌检查，只有成员调用把接收器
    // 钉成 globalThis（浏览器里即 window）才合法。Node（undici）不做该品牌检查，
    // Node 测试全绿也漏得掉，必须靠模拟品牌检查的单测兜底（dogfood 实测事故）。
    this.fetchImpl =
      options.fetchImpl ??
      ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    this.webSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url));
    this.onControl = options.onControl;
    this.onStatus = options.onStatus;
    // manualConnect 时保留 initialSince 作为首次 open 的起点（缺省 0 = 首连补全量环）。
    this.pendingSince = options.initialSince ?? 0;
    if (!options.manualConnect) this.connect(this.pendingSince);
  }

  /**
   * 手动模式下显式开启首连；自动模式下调用是幂等 no-op（连接已存在）。
   * 返回连接就绪 Promise，调用方通常改等 whenHello() 拿协议级起跑线。
   */
  open(): Promise<void> {
    if (this.socket || this.ready) return this.whenConnected();
    return this.connect(this.pendingSince);
  }

  /** 等当前连接就绪；连接已 open 时立即兑现。 */
  whenConnected(): Promise<void> {
    return this.ready ?? Promise.resolve();
  }

  /**
   * 等当前连接的 _hello 控制帧。open 只代表传输层建立，_hello 才是协议层就绪——
   * 服务端保证首帧即 _hello，其后才是环回放切片，故"回放落地窗口"以本承诺为界。
   * 重连后返回新连接的新承诺。
   */
  whenHello(): Promise<ControlFrame> {
    return this.helloPromise ?? Promise.reject(new Error("连接尚未建立"));
  }

  /** 最近收到的业务帧序号（重连 ?since 的输入）；seq:0 帧不推进。 */
  get seq(): number {
    return this.lastSeq;
  }

  /**
   * 订阅投影事件。允许多个处理器同名订阅（fan-out 在客户端本地复刻），
   * 返回幂等 Disposer：重复调用安全，最后一个处理器退出后清理空集合。
   */
  on<K extends keyof ProjectionEvents>(
    event: K,
    handler: (payload: ProjectionEvents[K]) => void,
  ): Disposer {
    const name = event as string;
    let set = this.handlers.get(name);
    if (!set) {
      set = new Set();
      this.handlers.set(name, set);
    }
    const typed = handler as (payload: unknown) => void;
    set.add(typed);
    return () => {
      set?.delete(typed);
      if (set && set.size === 0) this.handlers.delete(name);
    };
  }

  /**
   * 订阅原始业务帧（seq + event + payload）。与 on() 的区别：处理器跨重连世代存活
   *（store 不需要在每次 reconnect 后重新挂帧监听），且能拿到去重必需的导线 seq。
   * 返回幂等 Disposer。
   */
  onBusinessFrame(
    handler: (frame: { seq: number; event: string; payload: unknown }) => void,
  ): Disposer {
    this.frameHandlers.add(handler);
    return () => {
      this.frameHandlers.delete(handler);
    };
  }

  /** 订阅控制帧（_hello/_gap）；与 onBusinessFrame 平级，跨重连世代存活。 */
  onControlFrame(handler: (frame: ControlFrame) => void): Disposer {
    this.controlHandlers.add(handler);
    return () => {
      this.controlHandlers.delete(handler);
    };
  }

  /** 订阅连接状态变化；首次回调必为 "connecting"（connect 入口同步发出）。 */
  onStatusChange(handler: (status: CarrierConnectionStatus) => void): Disposer {
    this.statusHandlers.add(handler);
    return () => {
      this.statusHandlers.delete(handler);
    };
  }

  async send(command: RuntimeCommand): Promise<void> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
    if (response.status === 202) return;
    throw await toTransportError(response);
  }

  /**
   * 手动重连（M4 的指数退避策略在 store 层，本类只给机制）：
   * 拆掉旧连接后按 ?since=lastSeq 续流；显式传 since 可强制起点（gap 重建用 0）。
   */
  reconnect(since?: number): Promise<void> {
    this.teardownSocket();
    return this.connect(since ?? this.lastSeq);
  }

  /** 永久关闭：清理 socket 与全部处理器，之后不得再 send/on。 */
  close(): void {
    this.closed = true;
    this.teardownSocket();
    this.handlers.clear();
    this.frameHandlers.clear();
    this.controlHandlers.clear();
    this.statusHandlers.clear();
  }

  /** 状态双通道投递：构造选项回调（轻量用法）+ 订阅集合（store 组合用法）。 */
  private emitStatus(status: CarrierConnectionStatus): void {
    this.onStatus?.(status);
    for (const handler of this.statusHandlers) handler(status);
  }

  /** 建立一条新 WS 并接线；返回就绪 Promise 同时存到 this.ready。 */
  private connect(since: number): Promise<void> {
    this.emitStatus("connecting");
    const socket = this.webSocketFactory(buildWsUrl(this.baseUrl, since));
    this.socket = socket;
    // 每代连接各自一个 _hello 承诺；reconnect 后旧承诺被新承诺替换。
    this.helloPromise = new Promise<ControlFrame>((resolve) => {
      this.helloResolve = resolve;
    });

    // 具名监听器：teardown 时 removeEventListener 精确摘除。
    // 再加一层 socket 身份守卫——旧连接 close 握手完成前若有迟到帧，身份不符直接忽略，
    // 不能让上一代连接的帧推进新连接的 lastSeq 或打进当前处理器。
    const onOpen = (): void => {
      if (this.socket !== socket) return;
      this.emitStatus("open");
      resolveOpen();
    };
    const onError = (): void => {
      if (this.socket !== socket) return;
      // open 之后的错误由 close 事件收口；只让"打不开"拒绝就绪 Promise。
      if (socket.readyState !== WebSocket.OPEN) rejectOpen(new Error("WebSocket 连接失败"));
    };
    const onClose = (): void => {
      if (this.socket !== socket) return;
      if (!this.closed) this.emitStatus("closed");
    };
    const onMessage = (event: MessageEvent): void => {
      if (this.socket !== socket) return;
      this.dispatch(String(event.data));
    };

    let resolveOpen: () => void = () => {};
    let rejectOpen: (error: Error) => void = () => {};
    this.ready = new Promise<void>((resolve, reject) => {
      resolveOpen = resolve;
      rejectOpen = reject;
    });
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    socket.addEventListener("message", onMessage);
    // 把本代监听器登记到 socket 上，teardown 按同一引用摘除。
    this.socketTeardowns.set(socket, () => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      socket.removeEventListener("message", onMessage);
    });
    // 就绪拒绝不该炸出 unhandled rejection：调用方可以等也可以不等，
    // 失败语义经 onStatus("closed")/后续重连表达。
    this.ready.catch(() => {});
    return this.ready;
  }

  /** 解析一帧并分派：控制帧走专用回调，业务帧按名 fan-out。 */
  private dispatch(raw: string): void {
    let frame: WireFrame;
    try {
      frame = JSON.parse(raw) as WireFrame;
    } catch {
      // 协议纪律：服务端只发 JSON 文本帧；坏帧直接丢弃，不炸处理器链。
      return;
    }
    if (frame.event === "_hello" || frame.event === "_gap") {
      const control: ControlFrame = {
        event: frame.event as ControlFrame["event"],
        payload: frame.payload,
      };
      if (frame.event === "_hello") {
        // 协议首帧：兑现 whenHello；onControl 仍照常回调，两条消费面互不替代。
        this.helloResolve?.(control);
      }
      this.onControl?.(control);
      for (const handler of this.controlHandlers) handler(control);
      return;
    }
    // seq>0 才推进水位：无观测人体时业务帧是 seq:0"当下帧"，不可用于增量续流。
    if (frame.seq > 0) this.lastSeq = Math.max(this.lastSeq, frame.seq);
    // 帧级监听先于按名 fan-out：store 以帧流为折叠输入，on() 是便利的按名旁路。
    for (const handler of this.frameHandlers) {
      handler({ seq: frame.seq, event: frame.event, payload: frame.payload });
    }
    this.handlers.get(frame.event)?.forEach((handler) => handler(frame.payload));
  }

  /** 摘掉旧连接的全部监听并关闭，避免旧连接迟到帧污染新连接的处理器。 */
  private teardownSocket(): void {
    const old = this.socket;
    if (!old) return;
    this.socket = undefined;
    // 先摘监听再 close：close 握手完成前的迟到帧/close 事件都不再有回调入口；
    // 身份守卫（this.socket !== socket）是第二道保险。readyState 已终结时 close 是 no-op。
    this.socketTeardowns.get(old)?.();
    this.socketTeardowns.delete(old);
    old.close();
  }
}
